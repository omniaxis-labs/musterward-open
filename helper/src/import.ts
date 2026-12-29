import { createHash, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { branchSlug } from "./config.ts";
import { deliver, FLUSH_POLICY, type Policy } from "./deliver.ts";
import {
	checkEvent,
	findSecretField,
	MAX_BODY_BYTES,
	MIGRATION_ID,
	type MwEvent,
} from "./event.ts";
import { privateDir, writeFileAtomic } from "./files.ts";
import type { Deps } from "./index.ts";
import { normaliseRepository } from "./intake/repository.ts";
import { removeSpooled, type Spooled, setAside, writeSpool } from "./spool.ts";

/**
 * mw-push import: sends a local programme board's history to Musterward.
 *
 * The board is a JSON file `{ updatedAt, items: [...] }`. Each item's
 * history entries, oldest first, and then its current state (when that
 * differs from its last entry) become one `workstream.update` each, with
 * the entry's own time as occurred_at. The workstream is the item id as a
 * slug (with an optional prefix). Only the fields Musterward takes are
 * read: title, program (as programme), next, ownerAction (as owner_action),
 * branch, pr ("#15" or 15), migrations (comma separated) and each entry's
 * stage, status and note. Everything else in the file is never read into an
 * event.
 *
 * Every event passes the same checks and secret filter as `send`. One that
 * fails is skipped and counted; it is never trimmed or cleaned to fit.
 *
 * Event ids are deterministic: a UUIDv7 whose time is occurred_at and whose
 * other bits come from SHA-256 over the item id, the entry's time, and the
 * entry's stage, status and note. Re-running sends the same ids, and the
 * server drops an event id it already holds with the same body. A ledger of
 * the ids Musterward accepted or refused (~/.musterward/imports/<file
 * hash>.json) lets a re-run skip them without sending anything. The exit
 * code is non-zero when anything was refused, skipped or left waiting.
 *
 * Sends are paced, so a long history never crowds out the updates of work
 * going on now, and use the spool and the flush retry policy:
 * an event Musterward cannot take now stays in the spool and the run stops.
 */

/** The gap between two sends: about 55 a minute. */
export const IMPORT_PACE_MS = 1_100;
/** How often --watch looks at the file. */
export const WATCH_POLL_MS = 5_000;
/** How often --watch tries again events left waiting. */
export const WATCH_RETRY_MS = 60_000;
/** The largest board file read. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const SESSION = "board-import";
/** The flush policy (no caller waiting), logged as the import's own calls. */
const IMPORT_POLICY: Policy = { ...FLUSH_POLICY, command: "import" };

type Obj = Record<string, unknown>;
type UpdateEvent = Extract<MwEvent, { kind: "workstream.update" }>;

const isObject = (v: unknown): v is Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** A time from the file as the UTC instant it names, or null. */
function instant(v: unknown): { at: string; ms: number } | null {
	if (typeof v !== "string") return null;
	const ms = Date.parse(v);
	if (!Number.isFinite(ms)) return null;
	return { at: v, ms };
}

/**
 * A UUIDv7 for one event: the first 48 bits are `ms` (occurred_at), the rest
 * come from SHA-256 over the item id, the entry's time as written in the
 * file, its stage, status and note, with the version (7) and variant (10)
 * bits set. Two different entries made at the same moment get different
 * ids; an exact repeat keeps the same one.
 */
export function eventIdFor(e: {
	itemId: string;
	at: string;
	stage: unknown;
	status: unknown;
	note: unknown;
	ms: number;
}): string {
	const b = createHash("sha256")
		.update(JSON.stringify([e.itemId, e.at, e.stage, e.status, e.note ?? null]))
		.digest()
		.subarray(0, 16);
	let t = BigInt(Math.max(0, Math.floor(e.ms)));
	for (let i = 5; i >= 0; i--) {
		b[i] = Number(t & 0xffn);
		t >>= 8n;
	}
	b[6] = 0x70 | ((b[6] ?? 0) & 0x0f);
	b[8] = 0x80 | ((b[8] ?? 0) & 0x3f);
	const h = b.toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** "#15", "15" or 15 as 15; anything else is left out. */
function prNumber(v: unknown): number | undefined {
	const n =
		typeof v === "number"
			? v
			: typeof v === "string" && /^\s*#?\d{1,9}\s*$/.test(v)
				? Number(v.replace(/[#\s]/g, ""))
				: Number.NaN;
	return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * "20261101090000, 20261101090500" as a list. Musterward takes only 14-digit
 * migration ids, so a list holding anything else is left out whole.
 */
function migrationList(v: unknown): string[] | undefined {
	if (typeof v !== "string") return undefined;
	const ids = v
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (ids.length === 0 || ids.length > 50) return undefined;
	return ids.every((id) => MIGRATION_ID.test(id)) ? ids : undefined;
}

const optionalText = (v: unknown): string | undefined =>
	typeof v === "string" ? v : undefined;

function workstreamFor(itemId: string, prefix?: string): string | null {
	return branchSlug(prefix ? `${prefix}-${itemId}` : itemId);
}

export type BoardEvents = { events: UpdateEvent[]; skipped: number };

/**
 * The events a board holds, oldest first, each already checked. Throws when
 * the value is not a board at all (no items list).
 */
export function boardEvents(
	board: unknown,
	opts: { nowMs: number; prefix?: string; repository?: string },
): BoardEvents {
	if (!isObject(board) || !Array.isArray(board.items))
		throw new Error("The file has no items list.");
	const fileTime = instant(board.updatedAt);
	const events: UpdateEvent[] = [];
	let skipped = 0;

	for (const item of board.items) {
		if (!isObject(item) || typeof item.id !== "string") {
			skipped++;
			continue;
		}
		const itemId = item.id;
		const workstream = workstreamFor(itemId, opts.prefix);
		// The item's own repository when the board names one, else --repository.
		const repository =
			(typeof item.repository === "string"
				? normaliseRepository(item.repository)
				: null) ?? opts.repository;
		const shared = {
			title: optionalText(item.title),
			programme: optionalText(item.program),
			next: optionalText(item.next),
			owner_action: optionalText(item.ownerAction),
			branch: optionalText(item.branch),
			pr: prNumber(item.pr),
			migrations: migrationList(item.migrations),
		};
		const moments: Array<{
			at: { at: string; ms: number } | null;
			stage: unknown;
			status: unknown;
			note?: unknown;
		}> = [];
		const history = Array.isArray(item.history) ? item.history : [];
		for (const h of history) {
			if (!isObject(h)) {
				skipped++;
				continue;
			}
			moments.push({
				at: instant(h.at),
				stage: h.stage ?? item.stage,
				status: h.status ?? item.status,
				note: h.note,
			});
		}
		moments.sort((a, b) => (a.at?.ms ?? 0) - (b.at?.ms ?? 0));
		const last = moments.at(-1);
		if (!last || last.stage !== item.stage || last.status !== item.status)
			moments.push({
				at: instant(item.updatedAt) ?? fileTime,
				stage: item.stage,
				status: item.status,
			});

		for (const m of moments) {
			if (!m.at || workstream === null) {
				skipped++;
				continue;
			}
			const occurredAt = new Date(m.at.ms).toISOString();
			const data: Obj = { stage: m.stage, status: m.status };
			for (const [k, v] of Object.entries(shared))
				if (v !== undefined) data[k] = v;
			if (m.note !== undefined && m.note !== null) data.note = m.note;
			const checked = checkEvent(
				{
					event_id: eventIdFor({
						itemId,
						at: m.at.at,
						stage: m.stage,
						status: m.status,
						note: m.note,
						ms: m.at.ms,
					}),
					occurred_at: occurredAt,
					kind: "workstream.update",
					workstream,
					source: { tool: "cli", session: SESSION },
					...(repository ? { repository } : {}),
					data: orderData(data),
				},
				opts.nowMs,
			);
			if (
				!checked.ok ||
				checked.event.kind !== "workstream.update" ||
				findSecretField(checked.event) !== null ||
				Buffer.byteLength(JSON.stringify(checked.event)) > MAX_BODY_BYTES
			) {
				skipped++;
				continue;
			}
			events.push(checked.event);
		}
	}
	events.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
	return { events, skipped };
}

const DATA_ORDER = [
	"stage",
	"status",
	"title",
	"programme",
	"next",
	"owner_action",
	"note",
	"branch",
	"pr",
	"migrations",
];

function orderData(data: Obj): Obj {
	const out: Obj = {};
	for (const k of DATA_ORDER) if (k in data) out[k] = data[k];
	return out;
}

// ---------------------------------------------------------------------------
// The ledger, per board file: the ids Musterward accepted, and the ones it
// refused for good (a 4xx), so neither is sent again. Events left waiting
// are in neither, so they are tried again.

type Ledger = { accepted: Set<string>; refused: Set<string> };

function ledgerPath(home: string, file: string): string {
	const hash = createHash("sha256").update(resolve(file)).digest("hex");
	return join(privateDir(home, "imports"), `${hash.slice(0, 24)}.json`);
}

const strings = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function readLedger(path: string): Ledger {
	const empty = { accepted: new Set<string>(), refused: new Set<string>() };
	if (!existsSync(path)) return empty;
	try {
		const v = JSON.parse(readFileSync(path, "utf8")) as {
			ids?: unknown;
			refused?: unknown;
		};
		// Version 1 held accepted ids only.
		return {
			accepted: new Set(strings(v.ids)),
			refused: new Set(strings(v.refused)),
		};
	} catch {
		return empty;
	}
}

function writeLedger(path: string, l: Ledger): void {
	writeFileAtomic(
		path,
		JSON.stringify({ v: 2, ids: [...l.accepted], refused: [...l.refused] }),
	);
}

// ---------------------------------------------------------------------------
// The command.

export type ImportOptions = {
	file: string;
	prefix?: string;
	/** The repository for items that do not name their own. */
	repository?: string;
	/** Told how far each pass has got, for the portal's progress. */
	progress?: (p: {
		state: "syncing" | "done" | "failed";
		sent: number;
		total: number;
	}) => Promise<void>;
	/**
	 * Told when the first pass is over, and whether it left nothing undone,
	 * and when watching stops; each before its own last line, so the
	 * summary stays the last line on standard error.
	 */
	onFirstPass?: (ok: boolean) => void;
	onStopWatching?: () => void;
	/**
	 * Whether to keep watching: false once syncing was stopped
	 * (mw-push sync stop, or Stop syncing in Musterward).
	 */
	keepWatching?: () => boolean;
	watch: boolean;
	url: URL;
	keyId: string;
	label: string;
	privateKey: KeyObject;
};

type Tally = {
	sent: number;
	known: number;
	skipped: number;
	refused: number;
	waiting: number;
};

function readBoard(file: string): unknown {
	const size = statSync(file).size;
	if (size > MAX_FILE_BYTES) throw new Error("too large");
	return JSON.parse(readFileSync(file, "utf8"));
}

/** One pass over the file: sends what Musterward does not have yet. */
async function pass(
	d: Deps,
	o: ImportOptions,
	ledgerFile: string,
	stopped: () => boolean,
): Promise<Tally | string> {
	let board: unknown;
	try {
		board = readBoard(o.file);
	} catch {
		return "The file could not be read: it is not a Musterward work file (a JSON file with a list of items).";
	}
	let found: BoardEvents;
	try {
		found = boardEvents(board, {
			nowMs: d.now(),
			...(o.prefix ? { prefix: o.prefix } : {}),
			...(o.repository ? { repository: o.repository } : {}),
		});
	} catch {
		return "The file is not a Musterward work file (a JSON file with a list of items).";
	}
	const ledger = readLedger(ledgerFile);
	const t: Tally = {
		sent: 0,
		known: 0,
		skipped: found.skipped,
		refused: 0,
		waiting: 0,
	};
	const todo = found.events.filter((e) => {
		if (ledger.accepted.has(e.event_id)) t.known++;
		else if (ledger.refused.has(e.event_id)) t.refused++;
		else return true;
		return false;
	});
	const report = async (state: "syncing" | "done" | "failed") => {
		if (!o.progress || todo.length === 0) return;
		try {
			await o.progress({ state, sent: t.sent, total: todo.length });
		} catch {
			// Progress is for the portal; it never stops an import.
		}
	};
	await report("syncing");
	let first = true;
	for (let i = 0; i < todo.length; i++) {
		if (stopped()) {
			t.waiting += todo.length - i;
			break;
		}
		const event = todo[i] as UpdateEvent;
		if (!first) await d.sleep(IMPORT_PACE_MS);
		first = false;
		const body = JSON.stringify(event);
		const path = writeSpool(d, event.event_id, {
			v: 1,
			key_id: o.keyId,
			label: o.label,
			origin: o.url.origin,
			spooled_at: new Date(d.now()).toISOString(),
			body,
		});
		const spooled: Spooled = { eventId: event.event_id, path, entry: null };
		const r = await deliver(d, IMPORT_POLICY, {
			url: o.url,
			keyId: o.keyId,
			privateKey: o.privateKey,
			eventId: event.event_id,
			body,
		});
		if (r.result === "accepted") {
			removeSpooled(path);
			ledger.accepted.add(event.event_id);
			writeLedger(ledgerFile, ledger);
			t.sent++;
			await report("syncing");
		} else if (r.result === "rejected") {
			setAside(d, spooled);
			ledger.refused.add(event.event_id);
			writeLedger(ledgerFile, ledger);
			t.refused++;
		} else {
			// Unreachable, busy or not the ingest service: this one stays in
			// the spool, and the rest wait for the next run.
			if (r.result === "unexpected")
				d.err(
					`Musterward answered ${r.status}, not 202. Check MW_INGEST_ORIGIN.`,
				);
			t.waiting += todo.length - i;
			break;
		}
	}
	await report(t.waiting + t.refused > 0 ? "failed" : "done");
	return t;
}

function summary(t: Tally): string {
	const extra = [
		t.refused > 0
			? `${t.refused} refused by Musterward (see mw-push spool)`
			: null,
		t.waiting > 0 ? `${t.waiting} waiting` : null,
	].filter(Boolean);
	const base = `Imported: ${t.sent} sent, ${t.known} already known, ${t.skipped} skipped`;
	return extra.length === 0
		? `${base}.`
		: `${base}; ${extra.join(", ")}.${t.waiting > 0 ? " Run the import again later." : ""}`;
}

/** Whether a pass left anything undone: refused, skipped or waiting. */
const clean = (t: Tally) => t.refused + t.skipped + t.waiting === 0;

function fileStamp(file: string): string | null {
	try {
		const s = statSync(file);
		return `${s.mtimeMs}:${s.size}`;
	} catch {
		return null;
	}
}

/** Runs the import (and, with --watch, keeps it in step). */
export async function runImport(d: Deps, o: ImportOptions): Promise<number> {
	const ledgerFile = ledgerPath(d.home, o.file);
	let stop = false;
	const unsubscribe = o.watch
		? (d.onStop?.(() => {
				stop = true;
			}) ?? (() => {}))
		: () => {};
	try {
		let stamp = fileStamp(o.file);
		const first = await pass(d, o, ledgerFile, () => stop);
		if (typeof first === "string") {
			d.err(first);
			return 2;
		}
		o.onFirstPass?.(clean(first));
		d.err(summary(first));
		if (!o.watch) return clean(first) ? 0 : 1;

		d.err("Watching the file for changes. Press Ctrl-C to stop.");
		let last: Tally = first;
		let sinceRetry = 0;
		while (!stop) {
			await d.sleep(WATCH_POLL_MS);
			if (stop) break;
			if (o.keepWatching && !o.keepWatching()) {
				d.err(
					"Syncing was stopped (mw-push sync stop, or Stop syncing in Musterward), so this stops watching.",
				);
				break;
			}
			sinceRetry++;
			const now = fileStamp(o.file);
			const changed = now !== null && now !== stamp;
			// Events left waiting are tried again every 60 s, changed or not.
			const retry =
				last.waiting > 0 && sinceRetry * WATCH_POLL_MS >= WATCH_RETRY_MS;
			if (!changed && !retry) continue;
			if (changed) stamp = now;
			sinceRetry = 0;
			const t = await pass(d, o, ledgerFile, () => stop);
			// A file caught half-written is read again at its next change.
			if (typeof t === "string") {
				d.err(t);
				continue;
			}
			if (t.sent + t.waiting > 0 || changed) d.err(summary(t));
			last = t;
		}
		o.onStopWatching?.();
		d.err("Stopped watching.");
		return clean(last) ? 0 : 1;
	} finally {
		unsubscribe();
	}
}

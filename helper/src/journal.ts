import {
	appendFileSync,
	chmodSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { checkEvent, type MwEvent } from "./event.ts";
import { musterwardDir, privateDir, writeFileAtomic } from "./files.ts";

/**
 * Local mode's journal: the events this computer would have sent, kept here
 * while it is not connected.
 *
 *   ~/.musterward/journal/YYYY-MM.jsonl   one event a line (0600, folder 0700)
 *
 * An event is checked and scanned for secrets before it gets here, exactly
 * as before sending. A month goes once all of it is over 90 days old, then
 * the oldest months until the rest is at most 10 MB; that is done when a
 * month begins, when the journal is full, and when a coding session starts,
 * connected or not.
 */

export const JOURNAL_KEEP_MS = 90 * 86_400_000;
export const JOURNAL_MAX_BYTES = 10 * 1024 * 1024;
const MONTH_FILE = /^(\d{4})-(\d{2})\.jsonl$/;

export type JournalEntry = { received_at: string; event: MwEvent };

export function journalDir(home: string): string {
	return join(musterwardDir(home), "journal");
}

function isLinked(home: string): boolean {
	return [musterwardDir(home), journalDir(home)].some((p) =>
		lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink(),
	);
}

/** The folder, made if needed. One that is a link elsewhere is refused. */
function openDir(home: string): string {
	if (isLinked(home))
		throw Object.assign(new Error("the journal folder is a link"), {
			code: "EJOURNAL_LINK",
		});
	return privateDir(home, "journal");
}

function months(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((n) => MONTH_FILE.test(n))
		.sort();
}

/** Keeps one event. A new month, or a full journal, tidies the old ones. */
export function appendJournal(
	home: string,
	nowMs: number,
	event: MwEvent,
): void {
	const dir = openDir(home);
	const at = new Date(nowMs).toISOString();
	const file = join(dir, `${at.slice(0, 7)}.jsonl`);
	const isNew = !existsSync(file);
	appendFileSync(
		file,
		`${JSON.stringify({ received_at: at, event } satisfies JournalEntry)}\n`,
		{ mode: 0o600 },
	);
	chmodSync(file, 0o600);
	if (isNew || journalBytes(home) > JOURNAL_MAX_BYTES)
		pruneJournal(home, nowMs);
}

export function journalBytes(home: string): number {
	const dir = journalDir(home);
	// Another hook may remove a file between the listing and here.
	return months(dir).reduce(
		(n, f) =>
			n + (statSync(join(dir, f), { throwIfNoEntry: false })?.size ?? 0),
		0,
	);
}

export function pruneJournal(
	home: string,
	nowMs: number,
	maxBytes = JOURNAL_MAX_BYTES,
): void {
	// Files a link leads to are not the journal's to delete.
	if (isLinked(home)) return;
	const dir = journalDir(home);
	let kept = months(dir);
	for (const f of kept) {
		const m = MONTH_FILE.exec(f);
		// The first moment after the month: all of it is older than this.
		const end = Date.UTC(Number(m?.[1]), Number(m?.[2]), 1);
		if (nowMs - end > JOURNAL_KEEP_MS) rmSync(join(dir, f), { force: true });
	}
	kept = months(dir);
	while (kept.length > 1 && journalBytes(home) > maxBytes)
		rmSync(join(dir, kept.shift() as string), { force: true });
	const last = kept[0];
	if (last === undefined || journalBytes(home) <= maxBytes) return;
	// One month alone is too big: its newest half stays. A line another hook
	// adds in this instant can be lost, which a board can bear.
	const lines = readFileSync(join(dir, last), "utf8").split("\n");
	let bytes = 0;
	let from = lines.length;
	while (from > 0) {
		bytes += Buffer.byteLength(lines[from - 1] ?? "") + 1;
		if (bytes > maxBytes / 2) break;
		from--;
	}
	writeFileAtomic(join(dir, last), lines.slice(from).join("\n"));
}

/**
 * The events since `since` (all of them by default), oldest first. Each is
 * checked again, so a line that is damaged or was edited into something the
 * helper would not write is counted and left out. Never writes.
 */
export function readJournal(
	home: string,
	nowMs: number,
	o: { since?: number } = {},
): { events: MwEvent[]; skipped: number } {
	const dir = journalDir(home);
	const events: MwEvent[] = [];
	const seen = new Set<string>();
	let skipped = 0;
	const text = (f: string) => {
		try {
			return readFileSync(join(dir, f), "utf8");
		} catch {
			// Removed by another hook since the listing.
			return "";
		}
	};
	for (const f of months(dir))
		for (const line of text(f).split("\n")) {
			if (line === "") continue;
			let event: unknown;
			try {
				event = (JSON.parse(line) as { event?: unknown } | null)?.event;
			} catch {
				// Counted below.
			}
			const r = checkEvent(event, nowMs);
			if (!r.ok) {
				skipped++;
				continue;
			}
			if (seen.has(r.event.event_id)) continue;
			seen.add(r.event.event_id);
			if (Date.parse(r.event.occurred_at) >= (o.since ?? 0))
				events.push(r.event);
		}
	// Stable, so events of the same second stay in the order written.
	events.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
	return { events, skipped };
}

/** Removes the journal's own files, and the folder when nothing else is in it. */
export function clearJournal(home: string): void {
	const dir = openDir(home);
	for (const f of months(dir)) rmSync(join(dir, f), { force: true });
	if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
}

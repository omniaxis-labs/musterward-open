import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	readFileSync,
	renameSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { musterwardDir, privateDir, writeFileAtomic } from "./files.ts";
import { redactDeep } from "./intake/secret-filter.ts";

/**
 * The helper's activity log, so you can always see what it did: every
 * command it runs, every file it reads or changes for you, and every request
 * it makes, as one plain-English line and the exact detail.
 *
 *   ~/.musterward/activity.log         every entry, one JSON line each (0600),
 *                                      rolled to activity.log.1 at 2 MB;
 *   ~/.musterward/activity-outbox.jsonl entries waiting to be sent to
 *                                      Musterward (POST /v1/device), oldest
 *                                      first, at most 5,000.
 *
 * What is never written: the private key (it never leaves the Keychain or
 * its key file, and no entry is made from it), a request's signature (shown
 * as "signed"), and the pairing code beyond its first four characters. Any
 * field whose name says signature, private key, secret, password or token
 * is replaced before the entry is kept. `mw-push activity` shows the log.
 *
 * Sending the outbox is itself recorded only in the local log (local: true),
 * so the upload never feeds itself.
 */

export type ActivityKind = "command" | "file" | "request" | "state" | "error";

export type ActivityEntry = {
	id: string;
	at: string;
	kind: ActivityKind;
	summary: string;
	detail: Record<string, unknown>;
	/** Kept on this computer only. */
	local?: true;
};

export const LOG_FILE = "activity.log";
export const OUTBOX_FILE = "activity-outbox.jsonl";
export const LOG_ROLL_BYTES = 2 * 1024 * 1024;
export const OUTBOX_MAX = 5_000;
/** The largest detail kept; a request body past it is cut and marked. */
const DETAIL_MAX = 16_000;

/**
 * A copy of `v` fit to keep: hidden-named fields replaced, and every value
 * scanned for secret shapes (tokens, keys, addresses with a password), the
 * same scan the server runs again before it stores anything.
 */
export function redact(v: unknown): unknown {
	return redactDeep(v);
}

/** The pairing code as it may be shown: its first four characters only. */
export function maskCode(code: string): string {
	return `${code.replace(/[\s-]/g, "").slice(0, 4).toUpperCase()}-····`;
}

export class Activity {
	readonly #home: string;
	readonly #now: () => number;
	/** Prints each entry as it happens (interactive commands only). */
	echo: ((line: string) => void) | null;
	/** Keeps every entry on this computer: set while there is no workspace. */
	localOnly = false;

	constructor(
		home: string,
		now: () => number,
		echo: ((line: string) => void) | null = null,
	) {
		this.#home = home;
		this.#now = now;
		this.echo = echo;
	}

	get logPath(): string {
		return join(musterwardDir(this.#home), LOG_FILE);
	}

	get outboxPath(): string {
		return join(musterwardDir(this.#home), OUTBOX_FILE);
	}

	/** Keeps one entry (and, unless local, queues it for Musterward). */
	record(
		kind: ActivityKind,
		summary: string,
		detail: Record<string, unknown> = {},
		opts: { local?: boolean } = {},
	): ActivityEntry {
		let d = redact(detail) as Record<string, unknown>;
		if (JSON.stringify(d).length > DETAIL_MAX)
			d = {
				...Object.fromEntries(
					Object.entries(d).map(([k, v]) => [
						k,
						typeof v === "string" ? v.slice(0, 2_000) : v,
					]),
				),
				cut: true,
			};
		if (JSON.stringify(d).length > DETAIL_MAX) d = { cut: true };
		const local = opts.local || this.localOnly;
		const entry: ActivityEntry = {
			id: randomUUID(),
			at: new Date(this.#now()).toISOString(),
			kind,
			summary: summary.slice(0, 300),
			detail: d,
			...(local ? { local: true as const } : {}),
		};
		try {
			privateDir(this.#home);
			const line = `${JSON.stringify(entry)}\n`;
			if (
				existsSync(this.logPath) &&
				statSync(this.logPath).size + line.length > LOG_ROLL_BYTES
			)
				renameSync(this.logPath, `${this.logPath}.1`);
			appendFileSync(this.logPath, line, { mode: 0o600 });
			chmodSync(this.logPath, 0o600);
			if (!local) {
				appendFileSync(this.outboxPath, line, { mode: 0o600 });
				chmodSync(this.outboxPath, 0o600);
			}
		} catch {
			// The log is a record, not a gate.
		}
		if (this.echo) {
			this.echo(`  · ${entry.summary}`);
			const shown = showDetail(entry);
			if (shown) this.echo(`      ${shown}`);
		}
		return entry;
	}

	/** Entries waiting to be sent, oldest first. */
	pending(limit = 100): ActivityEntry[] {
		return readEntries(this.outboxPath)
			.filter((e) => !e.local)
			.slice(0, limit);
	}

	/** Drops the given entries from the outbox; keeps it at OUTBOX_MAX. */
	sent(ids: ReadonlySet<string>): void {
		const left = readEntries(this.outboxPath)
			.filter((e) => !ids.has(e.id))
			.slice(-OUTBOX_MAX);
		try {
			writeFileAtomic(
				this.outboxPath,
				left.map((e) => `${JSON.stringify(e)}\n`).join(""),
			);
		} catch {
			// Sent again next time; Musterward keeps each id once.
		}
	}

	/** The last `limit` entries of the log, oldest first. */
	recent(limit = 50): ActivityEntry[] {
		return [
			...readEntries(`${this.logPath}.1`),
			...readEntries(this.logPath),
		].slice(-limit);
	}
}

/** The one line of detail shown under an entry. */
export function showDetail(e: ActivityEntry): string | null {
	const d = e.detail;
	if (typeof d.command === "string")
		return `$ ${d.command}${typeof d.folder === "string" ? `   (in ${d.folder})` : ""}`;
	if (typeof d.method === "string" && typeof d.path === "string")
		return `${d.method} ${d.path}${typeof d.status === "number" ? ` → ${d.status}` : ""}${typeof d.bytes === "number" ? ` · ${d.bytes} bytes` : ""}`;
	if (typeof d.file === "string")
		return `${d.file}${typeof d.change === "string" ? `: ${d.change}` : ""}`;
	return null;
}

function readEntries(path: string): ActivityEntry[] {
	if (!existsSync(path)) return [];
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter(Boolean)
			.flatMap((l) => {
				try {
					const e = JSON.parse(l) as ActivityEntry;
					return typeof e?.id === "string" ? [e] : [];
				} catch {
					return [];
				}
			});
	} catch {
		return [];
	}
}

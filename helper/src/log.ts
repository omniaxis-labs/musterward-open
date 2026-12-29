import {
	appendFileSync,
	chmodSync,
	existsSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { privateDir } from "./files.ts";

/**
 * The local call log, ~/.musterward/log/calls-YYYY-MM.jsonl at mode 0600:
 * one line per request this client makes and per event it drops or sets
 * aside. Ids, codes and byte counts only: never a title, note, session,
 * signature or key.
 *
 * Files from more than 3 months before the current one are deleted when the
 * log is written, and a file stops growing at 5 MB (later lines that month
 * are not written).
 */

export const LOG_MAX_BYTES = 5 * 1024 * 1024;
const KEEP_MONTHS = 3;
const LOG_FILE = /^calls-(\d{4})-(\d{2})\.jsonl$/;

function monthIndex(year: number, month: number): number {
	return year * 12 + (month - 1);
}

function pruneOld(dir: string, nowMs: number): void {
	const now = new Date(nowMs);
	const current = monthIndex(now.getUTCFullYear(), now.getUTCMonth() + 1);
	for (const name of readdirSync(dir)) {
		const m = LOG_FILE.exec(name);
		if (!m) continue;
		if (current - monthIndex(Number(m[1]), Number(m[2])) > KEEP_MONTHS)
			rmSync(join(dir, name), { force: true });
	}
}
export type CallRecord = {
	command:
		| "send"
		| "flush"
		| "spool"
		| "import"
		| "check"
		| "session"
		| "ask"
		| "answers"
		| "train"
		| "merges";
	outcome:
		| "accepted"
		| "rejected"
		| "retry"
		| "failed"
		| "spooled"
		| "dropped"
		| "refused_locally"
		| "unexpected_status"
		| "ignored"
		| "paused"
		| "journalled"
		| "resent";
	event_id?: string;
	method?: "POST" | "GET";
	path?: string;
	status?: number;
	bytes?: number;
	reason?: string;
};

export function logCall(home: string, nowMs: number, rec: CallRecord): void {
	try {
		const dir = privateDir(home, "log");
		const month = new Date(nowMs).toISOString().slice(0, 7);
		const file = join(dir, `calls-${month}.jsonl`);
		pruneOld(dir, nowMs);
		const line = `${JSON.stringify({
			time: new Date(nowMs).toISOString(),
			...rec,
		})}\n`;
		const size = existsSync(file) ? statSync(file).size : 0;
		if (size + Buffer.byteLength(line) > LOG_MAX_BYTES) return;
		appendFileSync(file, line, { mode: 0o600 });
		chmodSync(file, 0o600);
	} catch {
		// The log is a record, not a gate: a full disk must not stop a send.
	}
}

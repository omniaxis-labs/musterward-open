import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	linkSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import {
	checkEvent,
	findSecretField,
	MAX_BODY_BYTES,
	UUID_V7,
} from "./event.ts";
import { musterwardDir, privateDir, writeFileAtomic } from "./files.ts";
import { validLabel } from "./keys.ts";
import { logCall } from "./log.ts";
import { ingestUrl } from "./sign.ts";

/**
 * Events waiting to be sent: ~/.musterward/spool/<event_id>.json, mode 0600
 * in a 0700 directory, each written atomically. A file holds the event body
 * exactly as it will be sent, plus the address it was queued for and the key
 * id and key label it is to be signed with. It never holds a signature or any key material: each flush
 * signs again with a fresh timestamp, keeping the body (and so its
 * event_id and occurred_at) byte for byte.
 *
 * The key id is kept because the key says which workspace an event belongs
 * to; signing a spooled event with whichever key is at hand could file it in
 * the wrong place.
 *
 * Events the server refused, and files that no longer pass the checks, are
 * moved to spool/rejected/ and never sent again.
 *
 * Both directories hold at most 1,000 files and nothing older than 30 days;
 * past that the oldest are deleted and each deletion is logged.
 */

export const SPOOL_MAX_FILES = 1_000;
export const SPOOL_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** A flush lock older than this is taken to be left by a crash. */
const LOCK_STALE_MS = 60 * 60_000;
const KEY_ID = /^[A-Za-z0-9_-]{1,100}$/;
const SPOOL_FILE =
	/^([0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;

export type SpoolEntry = {
	v: 1;
	key_id: string;
	label: string;
	/** Where it was queued for; absent from an older helper's entry. */
	origin?: string;
	spooled_at: string;
	/** The exact bytes to send. */
	body: string;
};

export type SpoolDeps = { home: string; now: () => number };

export type Spooled = {
	eventId: string;
	path: string;
	entry: SpoolEntry | null;
};

export function spoolDir(home: string): string {
	return join(musterwardDir(home), "spool");
}

export function rejectedDir(home: string): string {
	return join(spoolDir(home), "rejected");
}

function readEntry(path: string): SpoolEntry | null {
	try {
		const e = JSON.parse(readFileSync(path, "utf8")) as Partial<SpoolEntry>;
		if (
			e.v !== 1 ||
			typeof e.key_id !== "string" ||
			typeof e.label !== "string" ||
			!["string", "undefined"].includes(typeof e.origin) ||
			typeof e.spooled_at !== "string" ||
			typeof e.body !== "string"
		)
			return null;
		return e as SpoolEntry;
	} catch {
		return null;
	}
}

function spooledAt(s: Spooled): number {
	const t = s.entry ? Date.parse(s.entry.spooled_at) : Number.NaN;
	if (Number.isFinite(t)) return t;
	try {
		return statSync(s.path).mtimeMs;
	} catch {
		return 0;
	}
}

/** The spooled events in a directory, oldest first. Other files are ignored. */
export function listSpool(d: SpoolDeps, dir = spoolDir(d.home)): Spooled[] {
	if (!existsSync(dir)) return [];
	const out: Spooled[] = [];
	for (const name of readdirSync(dir)) {
		const m = SPOOL_FILE.exec(name);
		if (!m?.[1]) continue;
		const path = join(dir, name);
		out.push({ eventId: m[1], path, entry: readEntry(path) });
	}
	return out
		.map((s) => ({ s, at: spooledAt(s) }))
		.sort((a, b) => a.at - b.at || a.s.eventId.localeCompare(b.s.eventId))
		.map((x) => x.s);
}

/** Deletes what is past 30 days or beyond 1,000 files, oldest first, and logs each. */
export function prune(d: SpoolDeps, dir = spoolDir(d.home)): void {
	if (!existsSync(dir)) return;
	const now = d.now();
	const all = listSpool(d, dir);
	const drop = (s: Spooled, reason: string) => {
		rmSync(s.path, { force: true });
		logCall(d.home, now, {
			command: "spool",
			outcome: "dropped",
			event_id: s.eventId,
			reason,
		});
	};
	const kept: Spooled[] = [];
	for (const s of all) {
		if (now - spooledAt(s) > SPOOL_MAX_AGE_MS) drop(s, "older_than_30_days");
		else kept.push(s);
	}
	for (const s of kept.slice(0, Math.max(0, kept.length - SPOOL_MAX_FILES)))
		drop(s, "spool_full");
	// Temporary files left by a crash mid-write.
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".tmp")) continue;
		const p = join(dir, name);
		try {
			if (now - statSync(p).mtimeMs > LOCK_STALE_MS) rmSync(p, { force: true });
		} catch {
			// Already gone.
		}
	}
}

export function writeSpool(
	d: SpoolDeps,
	eventId: string,
	entry: SpoolEntry & { origin: string },
): string {
	const dir = privateDir(d.home, "spool");
	const path = join(dir, `${eventId}.json`);
	writeFileAtomic(path, JSON.stringify(entry));
	// The full check reads every file, so it runs here only when the count
	// is over the cap; flush and list run it every time.
	if (
		readdirSync(dir).filter((n) => SPOOL_FILE.test(n)).length > SPOOL_MAX_FILES
	)
		prune(d);
	return path;
}

export function removeSpooled(path: string): void {
	rmSync(path, { force: true });
}

/** Moves an event to spool/rejected/, where it is kept but never sent. */
export function setAside(d: SpoolDeps, s: Spooled): void {
	const dir = privateDir(d.home, "spool", "rejected");
	try {
		renameSync(s.path, join(dir, `${s.eventId}.json`));
	} catch {
		// A concurrent flush already moved or sent it.
		return;
	}
	prune(d, dir);
}

/**
 * Checks a spooled file before it is sent again: the body must be exactly
 * what this client would build (the closed checks, the secret filter, the
 * size cap), for the event id in the file name.
 */
export function sendable(
	s: Spooled,
	nowMs: number,
): s is Spooled & { entry: SpoolEntry } {
	const e = s.entry;
	if (!e || !KEY_ID.test(e.key_id) || !validLabel(e.label)) return false;
	if (e.origin !== undefined) {
		const to = ingestUrl(e.origin);
		if (!to.ok || to.url.origin !== e.origin) return false;
	}
	if (Buffer.byteLength(e.body) > MAX_BODY_BYTES) return false;
	let parsed: unknown;
	try {
		parsed = JSON.parse(e.body);
	} catch {
		return false;
	}
	const r = checkEvent(parsed, nowMs);
	return (
		r.ok &&
		UUID_V7.test(s.eventId) &&
		r.event.event_id === s.eventId &&
		JSON.stringify(r.event) === e.body &&
		findSecretField(r.event) === null
	);
}

export type Lock = {
	/** Removes the lock, only if it is still this holder's. */
	release: () => void;
	/** Marks the lock as in use now, so a long flush never looks stale. */
	refresh: () => void;
};

type LockFile = { pid?: unknown; token?: unknown };

function readLock(path: string): LockFile | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as LockFile;
	} catch {
		return null;
	}
}

/**
 * Takes the flush lock, spool/.lock, created exclusively and holding this
 * process's pid and a random token. Returns null while another live flush
 * holds it.
 *
 * A lock whose process is gone, or that has not been refreshed for an hour,
 * is taken over safely: it is first renamed to a name of its own, then read
 * again from there. If what was moved turns out to be a live lock that
 * another process had just taken, it is put back and this call gives up.
 */
export function acquireLock(
	d: SpoolDeps & { pid: number },
	/** Another lock under ~/.musterward (the renewal's). */
	place: { dir: string[]; name: string } = { dir: ["spool"], name: ".lock" },
): Lock | null {
	const dir = privateDir(d.home, ...place.dir);
	const path = join(dir, place.name);
	const stalePrefix = `${place.name}.`;
	const token = randomBytes(12).toString("hex");
	for (let tries = 0; tries < 3; tries++) {
		try {
			const fd = openSync(path, "wx", 0o600);
			try {
				writeSync(fd, JSON.stringify({ pid: d.pid, token, at: d.now() }));
			} finally {
				closeSync(fd);
			}
			return {
				release: () => {
					const held = readLock(path);
					if (held?.pid === d.pid && held.token === token)
						rmSync(path, { force: true });
				},
				refresh: () => {
					try {
						const t = new Date();
						utimesSync(path, t, t);
					} catch {
						// Gone: the next acquire by anyone will find no lock.
					}
				},
			};
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		}
		if (!lockIsStale(path, d.now())) return null;
		const moved = join(
			dir,
			`${stalePrefix}${randomBytes(6).toString("hex")}.stale`,
		);
		try {
			renameSync(path, moved);
		} catch {
			continue; // Someone else moved it first; try again.
		}
		if (!lockIsStale(moved, d.now())) {
			// A fresh lock was taken in between: give it back.
			try {
				linkSync(moved, path);
			} catch {
				// Another lock is already in place; leave that one.
			}
			rmSync(moved, { force: true });
			return null;
		}
		rmSync(moved, { force: true });
	}
	return null;
}

function lockIsStale(path: string, nowMs: number): boolean {
	let mtimeMs: number;
	try {
		mtimeMs = statSync(path).mtimeMs;
	} catch {
		// Gone since the failed create: there is nothing to wait for.
		return true;
	}
	if (nowMs - mtimeMs > LOCK_STALE_MS) return true;
	const held = readLock(path);
	// Unreadable while it is being written: treat it as live.
	if (!held) return false;
	const pid = held.pid;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
		return true;
	try {
		process.kill(pid, 0);
		return false;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ESRCH";
	}
}

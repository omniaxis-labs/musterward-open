import {
	existsSync,
	mkdirSync,
	readdirSync,
	statSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOG_MAX_BYTES, logCall } from "../src/log.ts";
import { acquireLock, spoolDir } from "../src/spool.ts";
import { tempHome, testDeps } from "./helpers.ts";

describe("the flush lock", () => {
	let h: ReturnType<typeof tempHome>;
	beforeEach(() => {
		h = tempHome();
	});
	afterEach(() => h.cleanup());

	it("release leaves alone a lock it no longer owns", () => {
		const d = testDeps(h.home, undefined);
		const lock = acquireLock(d);
		expect(lock).not.toBeNull();
		const path = join(spoolDir(h.home), ".lock");
		writeFileSync(
			path,
			JSON.stringify({ pid: process.pid, token: "someone-else" }),
		);
		lock?.release();
		expect(existsSync(path)).toBe(true);
	});

	it("two holders in one process are told apart", () => {
		const d = testDeps(h.home, undefined);
		const a = acquireLock(d);
		expect(acquireLock(d)).toBeNull();
		a?.release();
		const b = acquireLock(d);
		expect(b).not.toBeNull();
		b?.release();
		expect(existsSync(join(spoolDir(h.home), ".lock"))).toBe(false);
	});

	it("a stale lock is taken over by renaming it, leaving no stray files", () => {
		const d = testDeps(h.home, undefined);
		mkdirSync(spoolDir(h.home), { recursive: true });
		const path = join(spoolDir(h.home), ".lock");
		writeFileSync(path, JSON.stringify({ pid: process.pid, token: "old" }));
		const old = (Date.now() - 2 * 60 * 60_000) / 1000;
		utimesSync(path, old, old);
		const lock = acquireLock(d);
		expect(lock).not.toBeNull();
		expect(
			readdirSync(spoolDir(h.home)).filter((n) => n.startsWith(".lock")),
		).toEqual([".lock"]);
		lock?.release();
	});

	it("refresh keeps a live lock from looking stale", () => {
		const d = testDeps(h.home, undefined);
		const lock = acquireLock(d);
		const path = join(spoolDir(h.home), ".lock");
		const old = (Date.now() - 2 * 60 * 60_000) / 1000;
		utimesSync(path, old, old);
		lock?.refresh();
		expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(60_000);
		expect(acquireLock(d)).toBeNull();
		lock?.release();
	});
});

describe("the call log", () => {
	let h: ReturnType<typeof tempHome>;
	beforeEach(() => {
		h = tempHome();
	});
	afterEach(() => h.cleanup());

	const month = (ms: number) => new Date(ms).toISOString().slice(0, 7);
	const DAY = 24 * 60 * 60_000;

	it("deletes monthly files older than 3 months when it writes", () => {
		const now = Date.parse("2026-11-15T00:00:00Z");
		const dir = join(h.home, ".musterward", "log");
		mkdirSync(dir, { recursive: true });
		for (const m of ["2020-01", "2026-07", "2026-08", "2026-10"])
			writeFileSync(join(dir, `calls-${m}.jsonl`), "{}\n");
		writeFileSync(join(dir, "other.txt"), "keep");
		logCall(h.home, now, { command: "send", outcome: "accepted" });
		expect(readdirSync(dir).sort()).toEqual(
			[
				"calls-2026-08.jsonl",
				"calls-2026-10.jsonl",
				`calls-${month(now)}.jsonl`,
				"other.txt",
			].sort(),
		);
		expect(month(now - 100 * DAY)).toBe("2026-08");
	});

	it("stops a file growing past 5 MB", () => {
		const now = Date.now();
		const dir = join(h.home, ".musterward", "log");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `calls-${month(now)}.jsonl`);
		writeFileSync(file, "");
		truncateSync(file, LOG_MAX_BYTES - 10);
		logCall(h.home, now, {
			command: "send",
			outcome: "accepted",
			event_id: "x",
		});
		expect(statSync(file).size).toBe(LOG_MAX_BYTES - 10);
		expect(LOG_MAX_BYTES).toBe(5 * 1024 * 1024);
	});
});

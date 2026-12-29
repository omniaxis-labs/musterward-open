import {
	appendFileSync,
	mkdirSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MwEvent } from "../src/event.ts";
import {
	appendJournal,
	clearJournal,
	JOURNAL_KEEP_MS,
	journalBytes,
	journalDir,
	pruneJournal,
	readJournal,
} from "../src/journal.ts";
import { uuidv7 } from "../src/sign.ts";
import { mode, read, tempHome } from "./helpers.ts";

/** Local mode's journal: private files, bounded, and read with suspicion. */

const T = Date.UTC(2026, 11, 20, 3, 0, 0);
const DAY = 86_400_000;

function update(t: number, note = "x"): MwEvent {
	return {
		event_id: uuidv7(t),
		occurred_at: new Date(t).toISOString().replace(/\.\d+Z$/, "Z"),
		kind: "workstream.update",
		workstream: "w",
		source: { tool: "cli", session: "" },
		data: { stage: "development", status: "on_track", note },
	};
}

let h: { home: string; cleanup: () => void };
beforeEach(() => {
	h = tempHome();
});
afterEach(() => h.cleanup());
const files = () => readdirSync(journalDir(h.home)).sort();

describe("the journal", () => {
	it("keeps one line an event, in a file a month, readable by its owner only", () => {
		appendJournal(h.home, T, update(T));
		appendJournal(h.home, T + 1000, update(T + 1000));
		appendJournal(h.home, T + 20 * DAY, update(T + 20 * DAY));
		expect(files()).toEqual(["2026-12.jsonl", "2027-01.jsonl"]);
		const dec = join(journalDir(h.home), "2026-12.jsonl");
		expect(read(dec).trim().split("\n")).toHaveLength(2);
		expect(mode(journalDir(h.home))).toBe(0o700);
		expect(mode(dec)).toBe(0o600);
	});

	it("reads events oldest first, once each, and counts lines it does not trust", () => {
		const late = update(T + 5000, "late");
		const early = update(T, "early");
		for (const e of [late, early, early]) appendJournal(h.home, T + 5000, e);
		appendFileSync(
			join(journalDir(h.home), "2026-12.jsonl"),
			`not json\nnull\n${JSON.stringify({ event: { ...early, event_id: uuidv7(T), extra: 1 } })}\n`,
		);
		const r = readJournal(h.home, T + 6000);
		expect(r.events).toEqual([early, late]);
		expect(r.skipped).toBe(3);
		expect(readJournal(h.home, T + 6000, { since: T + 1 }).events).toEqual([
			late,
		]);
	});

	it("drops months over 90 days old, then the oldest until the rest fits", () => {
		const dir = journalDir(h.home);
		mkdirSync(dir, { recursive: true });
		for (const m of ["2026-08", "2026-10", "2026-11", "2026-12"])
			writeFileSync(join(dir, `${m}.jsonl`), `${"a".repeat(99)}\n`);
		pruneJournal(h.home, Date.UTC(2026, 8, 1) + JOURNAL_KEEP_MS + 1);
		expect(files()).toEqual([
			"2026-10.jsonl",
			"2026-11.jsonl",
			"2026-12.jsonl",
		]);
		pruneJournal(h.home, T, 200);
		expect(files()).toEqual(["2026-11.jsonl", "2026-12.jsonl"]);
	});

	it("keeps the newest of a single month that is too big, in whole lines", () => {
		for (let i = 0; i < 40; i++)
			appendJournal(h.home, T + i * 1000, update(T + i * 1000, `n${i}`));
		pruneJournal(h.home, T, 4_000);
		expect(journalBytes(h.home)).toBeLessThanOrEqual(2_000);
		const r = readJournal(h.home, T + 60_000);
		expect(r.skipped).toBe(0);
		expect(r.events.length).toBeGreaterThan(2);
		expect(r.events.at(-1)?.data).toMatchObject({ note: "n39" });
	});

	it("refuses a journal folder that is a link to somewhere else", () => {
		const other = join(h.home, "other");
		mkdirSync(other);
		mkdirSync(join(h.home, ".musterward"));
		symlinkSync(other, journalDir(h.home));
		expect(() => appendJournal(h.home, T, update(T))).toThrow(/link/);
		expect(() => clearJournal(h.home)).toThrow(/link/);
		expect(readdirSync(other)).toEqual([]);
		writeFileSync(join(other, "2020-01.jsonl"), "theirs");
		pruneJournal(h.home, T);
		expect(readdirSync(other)).toEqual(["2020-01.jsonl"]);
	});

	it("clears only its own files", () => {
		appendJournal(h.home, T, update(T));
		writeFileSync(join(journalDir(h.home), "mine.txt"), "keep");
		clearJournal(h.home);
		expect(files()).toEqual(["mine.txt"]);
	});
});

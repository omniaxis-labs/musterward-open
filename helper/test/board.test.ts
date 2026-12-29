import { describe, expect, it } from "vitest";
import {
	type BoardRow,
	foldJournal,
	pickRows,
	renderBoard,
} from "../src/board.ts";
import type { MwEvent } from "../src/event.ts";
import { uuidv7 } from "../src/sign.ts";
import { textWidth } from "../src/ui.ts";

/** The local board: the hosted board's rules, drawn for a terminal. */

const T = Date.UTC(2026, 11, 20, 3, 5, 0);
const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
const base = (t: number, workstream: string, repository?: string) => ({
	event_id: uuidv7(t),
	occurred_at: iso(t),
	workstream,
	...(repository ? { repository } : {}),
});
const session = (
	t: number,
	moment: "start" | "turn" | "end",
	w = "feat-search",
	title?: string,
): MwEvent => ({
	...base(t, w, "github.com/acme/web"),
	kind: "session.status",
	source: { tool: "claude-code", session: "s" },
	data: { moment, ...(title ? { title } : {}) },
});
type Update = Extract<MwEvent, { kind: "workstream.update" }>;
const update = (
	t: number,
	data: Update["data"],
	w = "feat-search",
): MwEvent => ({
	...base(t, w, "github.com/acme/web"),
	kind: "workstream.update",
	source: { tool: "cli", session: "" },
	data,
});
const row = (over: Partial<BoardRow> = {}): BoardRow => ({
	repository: "github.com/acme/web",
	workstream: "w",
	title: "Search",
	stage: "development",
	status: "on_track",
	note: null,
	tool: "claude-code",
	in_session: true,
	last_seen: iso(T),
	...over,
});

describe("foldJournal", () => {
	it("makes a session's branch a workstream, in development and on track", () => {
		expect(foldJournal([session(T, "start", "feat-search", "Search")])).toEqual(
			[row({ workstream: "feat-search" })],
		);
	});

	it("keeps a title and a status someone set when sessions carry on", () => {
		const [r] = foldJournal([
			session(T, "start", "feat-search", "Search"),
			update(T + MIN, {
				stage: "testing",
				status: "blocked",
				title: "Better search",
				note: "Needs an index",
			}),
			session(T + 2 * MIN, "turn", "feat-search", "Search"),
			session(T + 3 * MIN, "end", "feat-search", "Search"),
		]);
		expect(r).toMatchObject({
			title: "Better search",
			stage: "testing",
			status: "blocked",
			note: "Needs an index",
			tool: "claude-code",
			in_session: false,
			last_seen: iso(T + 3 * MIN),
		});
	});

	it("puts paused or not started work back on track when a session works, not when one ends", () => {
		for (const status of ["paused", "not_started"] as const) {
			const set = update(T, { stage: "design", status });
			expect(foldJournal([set, session(T + MIN, "end")])[0]?.status).toBe(
				status,
			);
			expect(foldJournal([set, session(T + MIN, "turn")])[0]?.status).toBe(
				"on_track",
			);
		}
	});

	it("names an update's workstream from its branch, and keeps repositories apart", () => {
		const a = update(T, { stage: "design", status: "on_track" });
		const b = { ...a, event_id: uuidv7(T), repository: "github.com/acme/api" };
		const rows = foldJournal([a, b]);
		expect(rows.map((r) => [r.repository, r.title])).toEqual([
			["github.com/acme/web", "Search"],
			["github.com/acme/api", "Search"],
		]);
	});

	it("ignores events that are not about a workstream's progress", () => {
		const q = {
			...base(T, "w"),
			kind: "agent.question_withdrawn",
			source: { tool: "cli", session: "" },
			data: { question_id: "x", reason: "answered_locally" },
		} as unknown as MwEvent;
		expect(foldJournal([q])).toEqual([]);
	});
});

describe("pickRows", () => {
	it("hides work finished over a week ago unless asked, and puts the latest first", () => {
		const old = row({
			title: "Old",
			status: "done",
			last_seen: iso(T - 8 * 1440 * MIN),
		});
		const recent = row({ title: "Recent", last_seen: iso(T - MIN) });
		const now = row({ title: "Now" });
		const titles = (all: boolean) =>
			pickRows([old, recent, now], { nowMs: T, all }).map((r) => r.title);
		expect(titles(false)).toEqual(["Now", "Recent"]);
		expect(titles(true)).toEqual(["Now", "Recent", "Old"]);
	});

	it("finds a repository by its address or its name, never by part of a name", () => {
		const rows = [row(), row({ repository: null })];
		const n = (repo: string) => pickRows(rows, { nowMs: T, repo }).length;
		expect(n("github.com/acme/web")).toBe(1);
		expect(n("Web")).toBe(1);
		expect(n("acme/web")).toBe(1);
		expect(n("eb")).toBe(0);
	});
});

describe("renderBoard", () => {
	const o = { nowMs: T, timeZone: "Australia/Sydney", width: 80, color: false };

	it("groups by repository and says when in 24-hour time, in the given zone", () => {
		const rows = [
			row({ note: "Index built" }),
			row({
				title: "Login",
				status: "waiting_owner",
				tool: "cli",
				last_seen: iso(T - 26 * 60 * MIN),
			}),
			row({ repository: null, title: "Loose", in_session: false }),
		];
		expect(renderBoard(rows, { ...o, footer: "Share it" })).toEqual([
			"github.com/acme/web",
			"  Search",
			"    On track · development",
			"    just now (14:05) · Claude Code",
			"    Index built",
			"  Login",
			"    Waiting for you · development",
			"    26 hours ago (19 Dec 12:05)",
			"",
			"No repository",
			"  Loose",
			"    On track · development",
			"    just now (14:05) · Claude Code, session ended",
			"",
			"Share it",
		]);
		expect(renderBoard([row()], { ...o, timeZone: "UTC" })[3]).toContain(
			"(03:05)",
		);
	});

	it("never runs past the window or cuts a word, down to 20 columns", () => {
		const r = row({
			title: "A fairly long title for a piece of work",
			note: "The index is built and the results page is next",
		});
		for (const width of [20, 40, 80]) {
			const lines = renderBoard([r], { ...o, width });
			for (const l of lines) expect(textWidth(l)).toBeLessThanOrEqual(width);
			const words = lines.join(" ").split(/\s+/);
			for (const w of `${r.title} ${r.note}`.split(" "))
				expect(words).toContain(w);
		}
	});

	it("shows colour only when asked, and never passes a control character on", () => {
		const r = row({ title: "a\u001b[2Jb", note: "one\ntwo\u0007" });
		const plain = renderBoard([r], o).join("\n");
		expect(plain).not.toContain("\u001b");
		expect(plain).not.toContain("\u0007");
		expect(renderBoard([row()], { ...o, color: true }).join("")).toContain(
			"\u001b[",
		);
	});
});

import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import type { ProcessRunner } from "../src/proc.ts";
import { PlainUi } from "../src/ui.ts";
import {
	findWorkFiles,
	looksLikeWorkFile,
	pickWorkFile,
	WORK_FILE_WORDS,
	workFileWords,
} from "../src/workfile.ts";
import { tempHome } from "./helpers.ts";

/**
 * Finding the work file: only files with a work file's
 * shape are offered, the person picks one (or the macOS file picker), and
 * what Musterward is told about it is its name and folder only.
 */

let h: { home: string; cleanup: () => void };
const board = JSON.stringify({
	updatedAt: "2026-11-02T08:00:00Z",
	items: [{ id: "checkout", title: "Checkout", history: [] }],
});

beforeEach(() => {
	h = tempHome();
	mkdirSync(join(h.home, "Code", "web", ".claude"), { recursive: true });
	mkdirSync(join(h.home, "Code", "api", "node_modules", "x"), {
		recursive: true,
	});
	writeFileSync(join(h.home, "Code", "web", ".claude", "board.json"), board);
	writeFileSync(join(h.home, "Code", "api", "state.json"), board);
	// Named like a board, but not one.
	writeFileSync(join(h.home, "Code", "api", "board-colours.json"), '{"a":1}');
	// A board inside node_modules is never offered.
	writeFileSync(
		join(h.home, "Code", "api", "node_modules", "x", "board.json"),
		board,
	);
	// The right shape but a name that says nothing: not looked at.
	writeFileSync(join(h.home, "Code", "api", "data.json"), board);
});
afterEach(() => h.cleanup());

const act = () => new Activity(h.home, () => Date.now());

describe("work files", () => {
	it("says in plain words what a work file is", () => {
		expect(WORK_FILE_WORDS).toMatch(
			/JSON file your coding agents keep their progress in/,
		);
		expect(WORK_FILE_WORDS).toMatch(/nothing else in it leaves this computer/);
	});

	it("knows a work file by its shape", () => {
		expect(looksLikeWorkFile(join(h.home, "Code", "api", "state.json"))).toBe(
			true,
		);
		expect(
			looksLikeWorkFile(join(h.home, "Code", "api", "board-colours.json")),
		).toBe(false);
		expect(looksLikeWorkFile(join(h.home, "nope.json"))).toBe(false);
	});

	it("finds the work files in the folders named, and only those", () => {
		const found = findWorkFiles([join(h.home, "Code")]);
		expect(found.map((f) => f.replace(h.home, "~")).sort()).toEqual([
			"~/Code/api/state.json",
			"~/Code/web/.claude/board.json",
		]);
	});

	it("never follows a symbolic link out of the folders named", () => {
		mkdirSync(join(h.home, "Elsewhere"));
		writeFileSync(join(h.home, "Elsewhere", "board.json"), board);
		symlinkSync(join(h.home, "Elsewhere"), join(h.home, "Code", "link"));
		symlinkSync(
			join(h.home, "Elsewhere", "board.json"),
			join(h.home, "Code", "state-link.json"),
		);
		const found = findWorkFiles([join(h.home, "Code")]);
		expect(
			found.some((f) => f.includes("Elsewhere") || f.includes("link")),
		).toBe(false);
	});

	it("asks to choose a file yourself, not that none was found, when it did not look", async () => {
		const lines: string[] = [];
		const ui = new PlainUi({
			err: (l) => lines.push(l),
			readLine: async () => "",
		});
		await pickWorkFile(
			{ home: h.home, platform: "darwin", activity: act(), ui, err: () => {} },
			[],
			{ terminal: true },
		);
		expect(lines.join("\n")).toContain("Choose your work file yourself?");
		expect(lines.join("\n")).not.toContain("No work file was found");
	});

	it("tells Musterward only the file's name and its folder", () => {
		expect(workFileWords("/opt/x/Code/web/board.json")).toEqual({
			name: "board.json",
			folder: "web",
		});
	});

	it("offers the files found as a numbered choice in a terminal", async () => {
		const typed = ["2"];
		const lines: string[] = [];
		const ui = new PlainUi({
			err: (l) => lines.push(l),
			readLine: async () => typed.shift() ?? null,
		});
		const a = act();
		const file = await pickWorkFile(
			{ home: h.home, platform: "linux", activity: a, ui, err: () => {} },
			[join(h.home, "Code")],
			{ terminal: true },
		);
		expect(file).toBe(join(h.home, "Code", "web", ".claude", "board.json"));
		expect(lines.join("\n")).toContain("1. ~/Code/api/state.json");
		expect(lines.join("\n")).toContain(WORK_FILE_WORDS);
		expect(a.recent(5).map((e) => e.summary)).toContain(
			"Found 2 possible work files",
		);
	});

	it("opens the macOS file picker for another file", async () => {
		const calls: string[] = [];
		const run: ProcessRunner = async (bin, args) => {
			calls.push([bin, ...args].join(" "));
			return { code: 0, stdout: "/opt/x/Elsewhere/board.json\n" };
		};
		const ui = new PlainUi({ err: () => {}, readLine: async () => "3" });
		const file = await pickWorkFile(
			{
				home: h.home,
				platform: "darwin",
				activity: act(),
				ui,
				err: () => {},
				run,
			},
			[join(h.home, "Code")],
			{ terminal: true },
		);
		expect(file).toBe("/opt/x/Elsewhere/board.json");
		expect(calls[0]).toContain("choose file");
	});

	it("asks in a macOS window when nobody is at a terminal", async () => {
		const run: ProcessRunner = async (_bin, args) =>
			(args[1] ?? "").startsWith("choose from list")
				? { code: 0, stdout: "~/Code/api/state.json\n" }
				: { code: 1, stdout: "" };
		const file = await pickWorkFile(
			{
				home: h.home,
				platform: "darwin",
				activity: act(),
				ui: new PlainUi({ err: () => {} }),
				err: () => {},
				run,
			},
			[join(h.home, "Code")],
			{ terminal: false },
		);
		expect(file).toBe(join(h.home, "Code", "api", "state.json"));
	});

	it("chooses nothing with nobody to ask and no macOS window", async () => {
		const file = await pickWorkFile(
			{
				home: h.home,
				platform: "linux",
				activity: act(),
				ui: new PlainUi({ err: () => {} }),
				err: () => {},
			},
			[join(h.home, "Code")],
			{ terminal: false },
		);
		expect(file).toBeNull();
	});
});

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import {
	addNote,
	hasNote,
	NOTE_BLOCK,
	NOTE_START,
	notePath,
	removeNote,
} from "../src/agent-note.ts";
import { main } from "../src/index.ts";
import { tempHome, testDeps } from "./helpers.ts";

/**
 * The agent note (agent-note.ts): offered by `hooks install` only in a
 * terminal and added only with a yes to its own question, with a copy of
 * the file kept first; `hooks remove` takes out exactly its lines.
 */

let h: { home: string; cleanup: () => void };
beforeEach(() => {
	h = tempHome();
	mkdirSync(join(h.home, ".claude"), { recursive: true });
});
afterEach(() => h.cleanup());

const claudeMd = () => join(h.home, ".claude", "CLAUDE.md");
const backups = () => {
	const dir = join(h.home, ".musterward", "backups");
	return existsSync(dir) ? readdirSync(dir) : [];
};
const hd = () => ({
	home: h.home,
	activity: new Activity(h.home, Date.now),
	now: Date.now,
});

describe("the note itself", () => {
	it("names the command and asks for no secrets", () => {
		expect(NOTE_BLOCK).toContain("mw-push send --stage");
		expect(NOTE_BLOCK).toContain("--status");
		expect(NOTE_BLOCK).toContain("--note");
		expect(NOTE_BLOCK).toMatch(/Never put secrets/);
	});

	it("goes in each tool's own instructions file", () => {
		expect(notePath(h.home, "claude-code")).toBe(claudeMd());
		expect(notePath(h.home, "codex")).toBe(join(h.home, ".codex", "AGENTS.md"));
	});
});

describe("addNote and removeNote", () => {
	it("adds the note once after what is there, with a copy first, and takes out exactly its lines", () => {
		const before = "# My rules\n\nAlways use British English.\n";
		writeFileSync(claudeMd(), before);
		expect(addNote(hd(), "claude-code")).toBe(true);
		const text = readFileSync(claudeMd(), "utf8");
		expect(text.startsWith(before)).toBe(true);
		expect(text).toContain(NOTE_BLOCK);
		expect(backups()).toHaveLength(1);
		// Twice changes nothing.
		expect(addNote(hd(), "claude-code")).toBe(false);
		expect(readFileSync(claudeMd(), "utf8")).toBe(text);
		// Lines added after it by the person stay.
		writeFileSync(claudeMd(), `${text}\nMy later rule.\n`);
		expect(removeNote(hd(), "claude-code")).toBe(true);
		expect(readFileSync(claudeMd(), "utf8")).toBe(
			`${before}\nMy later rule.\n`,
		);
		expect(hasNote(h.home, "claude-code")).toBe(false);
	});

	it("removes a file it made, and leaves a file it did not make", () => {
		expect(addNote(hd(), "codex")).toBe(true);
		const agents = join(h.home, ".codex", "AGENTS.md");
		expect(existsSync(agents)).toBe(true);
		expect(removeNote(hd(), "codex")).toBe(true);
		expect(existsSync(agents)).toBe(false);
		writeFileSync(claudeMd(), "");
		addNote(hd(), "claude-code");
		removeNote(hd(), "claude-code");
		expect(existsSync(claudeMd())).toBe(true);
	});
});

describe("removeNote with line endings changed", () => {
	it("still takes the note out of a file saved with CRLF", () => {
		writeFileSync(claudeMd(), "# Mine\n");
		addNote(hd(), "claude-code");
		const crlf = readFileSync(claudeMd(), "utf8").replace(/\n/g, "\r\n");
		writeFileSync(claudeMd(), crlf);
		expect(removeNote(hd(), "claude-code")).toBe(true);
		expect(readFileSync(claudeMd(), "utf8")).toBe("# Mine\r\n");
	});

	it("keeps the note recorded when its end marker was edited away", () => {
		addNote(hd(), "claude-code");
		const text = readFileSync(claudeMd(), "utf8");
		writeFileSync(claudeMd(), text.replace("<!-- Musterward: end -->", ""));
		expect(removeNote(hd(), "claude-code")).toBe(false);
		expect(hasNote(h.home, "claude-code")).toBe(true);
		writeFileSync(claudeMd(), text);
		expect(removeNote(hd(), "claude-code")).toBe(true);
	});
});

describe("mw-push hooks install and the note", () => {
	const settings = () => join(h.home, ".claude", "settings.json");

	it("asks a question of its own, and adds the note only with a yes", async () => {
		writeFileSync(settings(), "{}");
		const questions: string[] = [];
		const d = testDeps(h.home, undefined, {
			confirm: async (q) => {
				questions.push(q);
				// Yes to the hooks, no to the note.
				return !/note/i.test(q);
			},
		});
		expect(await main(["hooks", "install", "--tool", "claude-code"], d)).toBe(
			0,
		);
		expect(questions.some((q) => /note/i.test(q))).toBe(true);
		expect(existsSync(claudeMd())).toBe(false);
		expect(d.stderr.join("\n")).toMatch(/note was not added/);

		// Already on: the note is offered again, and a yes adds it.
		const yes = testDeps(h.home, undefined, { confirm: async () => true });
		expect(await main(["hooks", "install", "--tool", "claude-code"], yes)).toBe(
			0,
		);
		expect(readFileSync(claudeMd(), "utf8")).toContain(NOTE_START);
	});

	it("never adds the note with --yes alone, or without a terminal", async () => {
		writeFileSync(settings(), "{}");
		const d = testDeps(h.home, undefined, {});
		expect(
			await main(["hooks", "install", "--tool", "claude-code", "--yes"], d),
		).toBe(0);
		expect(existsSync(claudeMd())).toBe(false);
		expect(d.stderr.join("\n")).toMatch(
			/run mw-push hooks install in a terminal/,
		);
	});

	it("hooks remove lists the note and takes it out with the hooks", async () => {
		writeFileSync(settings(), "{}");
		writeFileSync(claudeMd(), "# Mine\n");
		await main(
			["hooks", "install", "--tool", "claude-code"],
			testDeps(h.home, undefined, { confirm: async () => true }),
		);
		expect(hasNote(h.home, "claude-code")).toBe(true);
		const d = testDeps(h.home, undefined, {});
		expect(await main(["hooks", "remove", "--yes"], d)).toBe(0);
		expect(d.stderr.join("\n")).toMatch(/take out the Musterward note/);
		expect(readFileSync(claudeMd(), "utf8")).toBe("# Mine\n");
	});
});

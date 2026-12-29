import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { readConfig } from "../src/config.ts";
import { main } from "../src/index.ts";
import type { ProcessRunner } from "../src/proc.ts";
import { safeText } from "../src/ui.ts";
import {
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * Nothing the helper prints can drive the terminal. A name from a folder, a
 * file or a server may hold escape codes: one that writes to the clipboard
 * (OSC 52), one that clears the screen, or a line break that fakes a line.
 */

const ESC = "\u001b";
const CLIPBOARD = `${ESC}]52;c;ZXZpbA==\u0007`;
const CLEAR = `${ESC}[2J`;
const C1_CLEAR = "\u009b2J";
const BAD = `a${CLIPBOARD}b${CLEAR}c${C1_CLEAR}d`;

/** Every control character but the line break a line may hold. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are the point
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

let h: { home: string; cleanup: () => void };
let stub: Stub;
beforeEach(async () => {
	h = tempHome();
	stub = await startStub();
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

const clean = (d: TestDeps) => {
	for (const line of [...d.stdout, ...d.stderr])
		expect(line, JSON.stringify(line)).not.toMatch(CONTROL);
};

describe("connect", () => {
	it("prints no escape code from a server's name or a folder's", async () => {
		const name = `${BAD}\nForged line`;
		const folder = join(h.home, "code");
		const project = join(folder, `web${CLEAR}\nForged folder`);
		mkdirSync(join(project, ".git"), { recursive: true });
		stub.respond((r: Recorded) =>
			r.path === "/v1/pair/submit"
				? { status: 202 }
				: r.path === "/v1/pair/poll"
					? {
							status: 200,
							body: JSON.stringify({
								state: "approved",
								key_id: "mwk_a",
								device_name: name,
							}),
						}
					: { status: 200, body: '{"ok":true,"requests":[]}' },
		);
		const run: ProcessRunner = async (_bin, args) =>
			args[0] === "remote"
				? { code: 0, stdout: "git@github.com:acme/web.git\n" }
				: { code: 0, stdout: `${BAD}\n` };
		const d = testDeps(h.home, stub.origin, {
			run,
			confirm: async () => true,
		});
		const code = await main(
			[
				"connect",
				"ABCD-2345",
				"--projects",
				folder,
				"--yes",
				"--store",
				"file",
			],
			d,
		);
		expect(code, d.stderr.join("\n")).toBe(0);
		const text = d.stderr.join("\n");
		expect(text).toContain("Found 1 project");
		clean(d);
		expect(text).not.toMatch(/^\s*Forged/m);
		expect(readConfig(h.home).device_name ?? "").not.toMatch(CONTROL);
	});
});

describe("activity", () => {
	beforeEach(() => {
		const log = new Activity(h.home, Date.now);
		log.record("command", `Looked in ${BAD}\nForged line`, {
			command: `git ${BAD}`,
			folder: `/srv/${BAD}\nForged folder`,
		});
	});

	it("prints no escape code, and no line the log did not mean", async () => {
		const d = testDeps(h.home, undefined);
		expect(await main(["activity"], d)).toBe(0);
		expect(d.stdout.join("\n")).toContain("Looked in a");
		clean(d);
		expect(d.stdout.join("\n")).not.toMatch(/^\s*Forged/m);
	});

	it("keeps --json valid, and free of them too", async () => {
		const d = testDeps(h.home, undefined);
		expect(await main(["activity", "--json"], d)).toBe(0);
		clean(d);
		const e = JSON.parse(d.stdout[0] ?? "");
		expect(e.summary).toContain("\nForged line");
	});
});

describe("the spool list", () => {
	it("prints a damaged entry's text without its escape codes", async () => {
		const dir = join(h.home, ".musterward", "spool");
		mkdirSync(dir, { recursive: true });
		const id = "01900000-0000-7000-8000-000000000001";
		writeFileSync(
			join(dir, `${id}.json`),
			JSON.stringify({
				v: 1,
				key_id: "k",
				label: "default",
				spooled_at: new Date().toISOString(),
				body: JSON.stringify({ kind: BAD, workstream: `w\nForged line` }),
			}),
		);
		const d = testDeps(h.home, undefined);
		await main(["spool"], d);
		expect(d.stdout.join("\n")).toContain(id);
		clean(d);
		expect(d.stdout.join("\n")).not.toMatch(/^\s*Forged/m);
	});
});

describe("the board", () => {
	it("keeps its own colours, and only those", async () => {
		const send = (argv: string[]) =>
			main(["send", ...argv], testDeps(h.home, undefined));
		await send([
			"--workstream",
			"w",
			"--stage",
			"testing",
			"--status",
			"on_track",
			"--title",
			`Title ${BAD}`,
			"--note",
			`Note ${BAD}`,
		]);
		const d = testDeps(h.home, undefined, { columns: () => 80 });
		expect(await main(["board"], d)).toBe(0);
		const text = d.stdout.join("\n");
		expect(text).toContain(`${ESC}[`);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the colours
		expect(text.replace(/\u001b\[[0-9;]*m/g, "")).not.toMatch(CONTROL);
	});
});

describe("a name that would show as something else", () => {
	it("has its reordering and hidden characters made visible", () => {
		for (const c of [0x202e, 0x2066, 0x200b, 0x200f, 0x2028, 0xfeff])
			expect(safeText(`a${String.fromCodePoint(c)}b`)).toBe("a?b");
	});

	it("has the rarer hidden characters made visible too", () => {
		for (const c of [
			0xad, 0x34f, 0x115f, 0x1160, 0x17b4, 0x180e, 0x2061, 0x2064, 0x206a,
			0x2800, 0x3164, 0xffa0, 0xfff9, 0xfffb, 0x1d173, 0xe0001, 0xe0061,
		])
			expect(safeText(`a${String.fromCodePoint(c)}b`), c.toString(16)).toBe(
				"a?b",
			);
		// What joins letters or picks a form has no work to do in these scripts.
		for (const c of [0x200c, 0x200d, 0xfe0f, 0x180b, 0xe0100])
			for (const before of ["a", "1", "\u00eb", "\u0436", "\u03b1"])
				expect(
					safeText(`${before}${String.fromCodePoint(c)}b`),
					`${before} ${c.toString(16)}`,
				).toBe(`${before}?b`);
		// Nor has a second one behind the first, or one behind an accent, a
		// dash, a quotation mark or a fixed space.
		expect(safeText("\u6771\u200d\u200d")).toBe("\u6771\u200d?");
		expect(safeText("\u2764\ufe0f\ufe0f")).toBe("\u2764\ufe0f?");
		for (const before of ["e\u0301", "\u2013", "\u2019", "\u00a0"])
			for (const c of ["\u200c", "\u200d", "\ufe0f"])
				expect(safeText(`${before}${c}x`)).toBe(`${before}?x`);
		// A hidden message in tag characters is no flag.
		expect(safeText("\u{1f3f4}\u{e0061}\u{e007f}")).toBe("\u{1f3f4}??");
	});

	it("keeps the joiners and forms that other scripts and emoji need", () => {
		for (const s of [
			"\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645",
			"PDF\u200c\u0647\u0627",
			"\u0915\u094d\u200d\u0937",
			"\u1820\u180e\u1820",
			"\u115f\u1161",
			"\u1100\u1160",
			"\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
			"\u{1f3f3}\ufe0f\u200d\u{1f308}",
			"\u845b\u{e0100}",
			"\u2764\ufe0f\u200d\u{1f525}",
			"1\ufe0f\u20e3",
			"1\ufe0e\u20e3",
			"\u0647\u064e\u200d",
			"\u{1f469}\u{1f3fd}\u200d\u{1f4bb}",
		])
			expect(safeText(s)).toBe(s);
	});

	it("keeps accents, other scripts and joined emoji", () => {
		const joined = ["1F469", "200D", "1F4BB"]
			.map((h) => String.fromCodePoint(Number.parseInt(h, 16)))
			.join("");
		for (const s of ["Zoë", "東京", "שלום", joined])
			expect(safeText(s)).toBe(s);
	});
});

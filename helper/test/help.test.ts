import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STAGES, STATUSES } from "../src/event.ts";
import { main } from "../src/index.ts";
import { tempHome } from "./helpers.ts";

/**
 * What an agent sees when it asks how, or gets `send` wrong. Real agents each
 * needed two to four tries at first: `--help` was an unknown option, and a
 * mistake was answered with every command there is.
 */
describe("help", () => {
	let h: ReturnType<typeof tempHome>;
	let out: string[];
	let err: string[];
	const run = (...argv: string[]) =>
		main(argv, {
			home: h.home,
			env: {},
			out: (l) => out.push(l),
			err: (l) => err.push(l),
			fetch: async () => {
				throw new Error("help asks nothing of anyone");
			},
		});
	beforeEach(() => {
		h = tempHome();
		out = [];
		err = [];
	});
	afterEach(() => h.cleanup());

	it("answers send --help with what an update needs, and nothing else", async () => {
		for (const flag of ["--help", "-h"]) {
			out = [];
			expect(await run("send", flag)).toBe(0);
			const text = out.join("\n");
			for (const word of [...STAGES, ...STATUSES]) expect(text).toContain(word);
			expect(text).toContain("both a stage and a status");
			expect(text).toContain("--objective <name>");
			expect(text).not.toContain("mw-push connect");
			expect(text.split("\n").length).toBeLessThan(16);
		}
		expect(err).toEqual([]);
	});

	it("answers a mistake in send with send's own help", async () => {
		expect(await run("send", "The work is done")).toBe(2);
		const text = err.join("\n");
		expect(text).toContain("Unexpected argument in position 1");
		expect(text).toContain("the words go in --note");
		expect(text).not.toContain("mw-push connect");
		expect(text).not.toContain("The work is done");
		expect(out).toEqual([]);
	});

	it("takes --help as a value where a value is due", async () => {
		expect(await run("send", "--note", "--help", "--nonsense")).toBe(2);
		expect(out).toEqual([]);
		expect(err.join("\n")).toContain("Unknown option --nonsense");
	});

	it("lists every command for help, and does nothing else", async () => {
		for (const argv of [
			["--help"],
			["-h"],
			["help"],
			["connect", "--help"],
			["hooks", "--help"],
			["local", "--help"],
		]) {
			out = [];
			expect(await run(...argv), argv.join(" ")).toBe(0);
			expect(out.join("\n")).toContain("mw-push connect <CODE>");
		}
		out = [];
		expect(await run("ask", "--help")).toBe(0);
		expect(out.join("\n")).toMatch(/^Usage: mw-push ask /);
		expect(err).toEqual([]);
		out = [];
		expect(await run("nonsense", "--help")).toBe(2);
		expect(out).toEqual([]);
		expect(err[0]).toBe("Unknown command");
	});
});

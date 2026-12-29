import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeConfig } from "../src/config.ts";
import { main } from "../src/index.ts";
import {
	deadOrigin,
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";
import { initFileKey } from "./sign.test.ts";

/**
 * An update goes only to the place it was meant for: what waits in the spool
 * remembers where it was queued for, and the key saved for one place never
 * signs for another.
 */

let h: { home: string; cleanup: () => void };
let a: Stub;
let b: Stub;

beforeEach(async () => {
	h = tempHome();
	await initFileKey(testDeps(h.home, undefined));
	a = await startStub();
	b = await startStub();
	for (const s of [a, b]) s.respond((_: Recorded) => ({ status: 202 }));
});
afterEach(async () => {
	await a.close();
	await b.close();
	h.cleanup();
});

const spool = () => join(h.home, ".musterward", "spool");
const waiting = () =>
	readdirSync(spool()).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n));
const entry = (): Record<string, unknown> =>
	JSON.parse(readFileSync(join(spool(), waiting()[0] as string), "utf8"));
const SEND = ["send", "--workstream", "w", "--heartbeat"];
const KEY = ["--key-id", "mwk_a", "--label", "default"];
const said = (d: TestDeps) => d.stderr.join("\n");

describe("what waits in the spool goes only where it was queued for", () => {
	it("records the place, and waits when a flush is for another", async () => {
		const away = await deadOrigin();
		expect(await main([...SEND, ...KEY], testDeps(h.home, away))).toBe(0);
		expect(entry().origin).toBe(away);

		const d = testDeps(h.home, b.origin);
		expect(await main(["spool", "--flush"], d)).toBe(0);
		expect(b.requests).toHaveLength(0);
		expect(waiting()).toHaveLength(1);
		expect(said(d)).toContain("Sent 0; 1 waiting; 0 set aside.");
		expect(said(d)).toContain("1 of them is for another address");

		// The same place again: it goes.
		const path = join(spool(), waiting()[0] as string);
		writeFileSync(path, JSON.stringify({ ...entry(), origin: a.origin }));
		const back = testDeps(h.home, a.origin);
		expect(await main(["spool", "--flush"], back)).toBe(0);
		expect(a.requests).toHaveLength(1);
		expect(waiting()).toHaveLength(0);
		expect(said(back)).not.toContain("another address");
	});

	it("sends an older helper's entry, which names no place, only where connect saved", async () => {
		await main([...SEND, ...KEY], testDeps(h.home, await deadOrigin()));
		const path = join(spool(), waiting()[0] as string);
		const { origin: _, ...older } = entry();
		writeFileSync(path, JSON.stringify(older));

		writeConfig(h.home, { ingest_origin: a.origin });
		await main(["spool", "--flush"], testDeps(h.home, b.origin));
		expect(b.requests).toHaveLength(0);
		expect(waiting()).toHaveLength(1);
		await main(["spool", "--flush"], testDeps(h.home, undefined));
		expect(a.requests).toHaveLength(1);
		expect(waiting()).toHaveLength(0);
	});

	it("sends such an entry to MW_INGEST_ORIGIN when connect saved nothing", async () => {
		await main([...SEND, ...KEY], testDeps(h.home, await deadOrigin()));
		const path = join(spool(), waiting()[0] as string);
		const { origin: _, ...older } = entry();
		writeFileSync(path, JSON.stringify(older));
		await main(["spool", "--flush"], testDeps(h.home, b.origin));
		expect(b.requests).toHaveLength(1);
	});

	it("sets aside an entry whose place is not an address", async () => {
		await main([...SEND, ...KEY], testDeps(h.home, await deadOrigin()));
		const path = join(spool(), waiting()[0] as string);
		writeFileSync(path, JSON.stringify({ ...entry(), origin: "elsewhere" }));
		const d = testDeps(h.home, b.origin);
		await main(["spool", "--flush"], d);
		expect(b.requests).toHaveLength(0);
		expect(said(d)).toContain("1 set aside");
	});
});

describe("the saved key signs only for the place it was saved with", () => {
	const env = (more: Record<string, string> = {}) => ({
		env: { MW_INGEST_ORIGIN: b.origin, ...more },
	});
	beforeEach(() =>
		writeConfig(h.home, {
			key_id: "mwk_a",
			label: "default",
			ingest_origin: a.origin,
		}),
	);

	it.each([
		["send", SEND],
		["send with a key id alone", [...SEND, "--key-id", "mwk_b"]],
		["send with a label alone", [...SEND, "--label", "default"]],
		["a dry run", [...SEND, "--dry-run"]],
		["session", ["session", "start", "--workstream", "w"]],
		["check", ["check", "--workstream", "w"]],
		["answers", ["answers", "--wait", "0"]],
		["import", ["import", "--file", "board.json"]],
	] as Array<[string, string[]]>)(
		"refuses, and says why: %s",
		async (_name, argv) => {
			const d = testDeps(h.home, undefined, env());
			expect(await main(argv, d)).not.toBe(0);
			expect(a.requests).toHaveLength(0);
			expect(b.requests).toHaveLength(0);
			expect(d.stdout).toEqual([]);
			expect(said(d)).toContain(
				"MW_INGEST_ORIGIN names another address than the one this computer is connected to",
			);
			expect(said(d)).toContain("both a key id and a label");
		},
	);

	it("sync sends no report there, and says why", async () => {
		const d = testDeps(h.home, undefined, env());
		await main(["sync"], d);
		expect(b.requests).toHaveLength(0);
		expect(said(d)).toContain("names another address");
	});

	it("sends there with a key id and a label, by option or by environment", async () => {
		const option = testDeps(h.home, undefined, env());
		expect(await main([...SEND, ...KEY], option)).toBe(0);
		const both = { MW_KEY_ID: "mwk_b", MW_KEY_LABEL: "default" };
		expect(await main(SEND, testDeps(h.home, undefined, env(both)))).toBe(0);
		const mixed = testDeps(h.home, undefined, env({ MW_KEY_ID: "mwk_b" }));
		expect(await main([...SEND, "--label", "default"], mixed)).toBe(0);
		expect(b.requests).toHaveLength(3);
		expect(a.requests).toHaveLength(0);
	});

	it("is as before when the two are the same place, or nothing was saved", async () => {
		const same = testDeps(h.home, `${a.origin}/`);
		expect(await main(SEND, same)).toBe(0);
		expect(a.requests).toHaveLength(1);

		// A build server: its place in the environment, its key id set by hand.
		const ci = tempHome();
		try {
			await initFileKey(testDeps(ci.home, undefined));
			writeConfig(ci.home, { key_id: "mwk_ci" });
			const d = testDeps(ci.home, b.origin);
			expect(await main(SEND, d)).toBe(0);
			expect(b.requests).toHaveLength(1);
			expect(said(d)).toBe("");
		} finally {
			ci.cleanup();
		}
	});
});

describe("a question on record belongs to the place it was asked at", () => {
	it("is neither sent again nor read at another", async () => {
		const ask = [
			"ask",
			"--question",
			"Which path?",
			"--background",
			"Two paths exist.",
			"--if-left",
			"The release waits.",
			"--if-fixed",
			"The release goes out.",
			...["One=First", "Two=Second", "Three=Third"].flatMap((o) => [
				"--option",
				o,
			]),
			"--recommend",
			"1",
			"--wait",
			"0",
			"--workstream",
			"w",
			...KEY,
		];
		await main(ask, testDeps(h.home, await deadOrigin()));
		const d = testDeps(h.home, b.origin);
		expect(await main(["answers", "--wait", "0", ...KEY], d)).toBe(4);
		expect(b.requests).toHaveLength(0);
	});
});

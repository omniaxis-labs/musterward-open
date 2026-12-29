import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readConfig, writeConfig } from "../src/config.ts";
import { main } from "../src/index.ts";
import { initKey } from "../src/keys.ts";
import { approvedKinds } from "../src/requests.ts";
import { plistPath } from "../src/service.ts";
import { WORK_FILE_WORDS } from "../src/workfile.ts";
import {
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * Bringing in past work and keeping it in sync: the
 * helper says what a work file is, offers the ones it finds where the
 * person let it look, remembers the one chosen, keeps it in sync from the
 * background helper, tells Musterward its name (never its path), and stops
 * when the portal asks.
 */

const SAMPLE = join(import.meta.dirname, "fixtures", "board-sample.json");

let h: { home: string; cleanup: () => void };
let stub: Stub;
let board: string;
const requests: Array<{ id: string; kind: string }> = [];

beforeEach(async () => {
	h = tempHome();
	const r = await initKey(testDeps(h.home, undefined), "musterward", "file");
	if (!r.ok) throw new Error("no key");
	stub = await startStub(r.publicKeyB64);
	writeConfig(h.home, {
		key_id: "mwk_live",
		label: "musterward",
		ingest_origin: stub.origin,
	});
	mkdirSync(join(h.home, "Code", "web"), { recursive: true });
	board = join(h.home, "Code", "web", "board.json");
	copyFileSync(SAMPLE, board);
	requests.length = 0;
	// Events: 202 when signed; the device report: the portal's requests,
	// handed out with every report until the computer says how each went.
	stub.respond((rec: Recorded) => {
		if (rec.path === "/v1/device") {
			const done = new Set(
				((rec.json?.request_updates ?? []) as Array<{ id: string }>).map(
					(u) => u.id,
				),
			);
			for (let i = requests.length - 1; i >= 0; i--)
				if (done.has(requests[i]?.id ?? "")) requests.splice(i, 1);
			return {
				status: 200,
				body: JSON.stringify({ ok: true, requests }),
			};
		}
		return rec.verified?.ok ? { status: 202 } : { status: 401 };
	});
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

/** A person at a terminal who types these answers, in order. */
function typing(answers: string[], over: Partial<TestDeps> = {}): TestDeps {
	return testDeps(h.home, undefined, {
		cwd: () => join(h.home, "Code"),
		readLine: async () => answers.shift() ?? null,
		...over,
	});
}

const reports = () =>
	stub.requests
		.filter((r) => r.path === "/v1/device")
		.map((r) => r.json?.report as Record<string, unknown> | undefined)
		.filter(Boolean);
const events = () => stub.requests.filter((r) => r.path === "/v1/events");

describe("mw-push import, without --file, in a terminal", () => {
	it("says what a work file is, looks after a yes, brings in the one chosen, and keeps it in sync after a yes", async () => {
		// Look? Enter (yes). Which? 1. Keep in sync? Enter (yes).
		const d = typing(["", "1", ""]);
		expect(await main(["import"], d)).toBe(0);
		const out = d.stderr.join("\n");
		expect(out).toContain(WORK_FILE_WORDS);
		expect(out).toContain("1. ~/Code/web/board.json");
		expect(out).toMatch(/Step 1 of 4: Choose your work file/);
		expect(events().length).toBeGreaterThan(0);
		expect(readConfig(h.home)).toMatchObject({
			board_file: board,
			board_sync: true,
		});
		expect(reports().at(-1)?.work_file).toEqual({
			name: "board.json",
			folder: "web",
			syncing: true,
		});
		expect(JSON.stringify(stub.requests.map((r) => r.json))).not.toContain(
			h.home,
		);
	});

	it("brings in nothing, and says how to name one, when nothing is chosen", async () => {
		const d = typing(["n", ""]);
		expect(await main(["import"], d)).toBe(1);
		expect(d.stderr.join("\n")).toContain("mw-push import --file <path>");
		expect(events()).toHaveLength(0);
		expect(readConfig(h.home).board_sync).toBeUndefined();
	});

	it("still needs --file with nobody at a terminal", async () => {
		const d = testDeps(h.home, undefined);
		expect(await main(["import"], d)).toBe(2);
		expect(d.stderr.join("\n")).toContain("--file");
	});
});

describe("the portal's Bring in past work", () => {
	it("looks where the person let it, asks which file, and keeps it in sync", async () => {
		writeConfig(h.home, { project_roots: [join(h.home, "Code")] });
		requests.push({
			id: "22222222-2222-4222-8222-222222222222",
			kind: "history_import",
		});
		// Allow? y. Which file? 1.
		const d = typing(["y", "1"]);
		expect(await main(["sync"], d)).toBe(0);
		const out = d.stderr.join("\n");
		expect(out).toContain("Musterward asks: Bring in past work");
		expect(out).toContain(WORK_FILE_WORDS);
		expect(out).toContain("1. ~/Code/web/board.json");
		expect(readConfig(h.home)).toMatchObject({
			board_file: board,
			board_sync: true,
		});
		expect(events().length).toBeGreaterThan(0);
		const update = stub.requests.find((r) => r.json?.request_updates)?.json
			?.request_updates as Array<{ state: string; message: string }>;
		expect(update?.[0]).toMatchObject({ state: "done" });
		expect(update?.[0]?.message).toContain("kept in sync");
	});

	it("stops syncing when asked, without a question, and says so", async () => {
		writeConfig(h.home, { board_file: board, board_sync: true });
		requests.push({
			id: "33333333-3333-4333-8333-333333333333",
			kind: "board_sync_stop",
		});
		const d = typing([]);
		expect(await main(["sync"], d)).toBe(0);
		expect(readConfig(h.home).board_sync).toBe(false);
		expect(d.stderr.join("\n")).not.toContain("Your answer is needed");
		const update = stub.requests.find((r) => r.json?.request_updates)?.json
			?.request_updates as Array<{ state: string; message: string }>;
		expect(update?.[0]).toMatchObject({
			state: "done",
			message: expect.stringContaining("Stopped keeping the work file in sync"),
		});
		expect(reports().at(-1)?.work_file).toMatchObject({ syncing: false });
	});
});

describe("the background helper keeps the chosen file in sync", () => {
	it("brings the file in while syncing is on, and not after it is stopped", async () => {
		writeConfig(h.home, { board_file: board, board_sync: true });
		expect(await main(["sync"], testDeps(h.home, undefined))).toBe(0);
		const sent = events().length;
		expect(sent).toBeGreaterThan(0);
		writeConfig(h.home, { board_sync: false });
		copyFileSync(SAMPLE, board);
		// A changed file is not looked at once syncing is off.
		const before = stub.requests.length;
		expect(await main(["sync"], testDeps(h.home, undefined))).toBe(0);
		expect(
			stub.requests.slice(before).filter((r) => r.path === "/v1/events"),
		).toHaveLength(0);
	});
});

describe("Stop syncing stops every kind of sync", () => {
	const changed = () => {
		// A new history entry, so the file has something new to send.
		const j = JSON.parse(readFileSync(board, "utf8"));
		j.items[0].history.push({
			at: new Date().toISOString(),
			stage: "testing",
			status: "on_track",
			note: `More ${Math.random()}`,
		});
		writeFileSync(board, JSON.stringify(j));
	};
	const sent = () => events().length;

	it("a background helper installed with --board: moved into the config once, then stopped by Stop syncing", async () => {
		const d = () => testDeps(h.home, undefined);
		expect(await main(["sync", "--board", board], d())).toBe(0);
		expect(readConfig(h.home)).toMatchObject({
			board_file: board,
			board_sync: true,
		});
		expect(sent()).toBeGreaterThan(0);
		requests.push({
			id: "44444444-4444-4444-8444-444444444444",
			kind: "board_sync_stop",
		});
		await main(["sync", "--board", board], d());
		expect(readConfig(h.home).board_sync).toBe(false);
		const before = sent();
		changed();
		await main(["sync", "--board", board], d());
		expect(sent()).toBe(before);
	});

	it("a running import --watch stops watching", async () => {
		let sleeps = 0;
		const d = testDeps(h.home, undefined, {
			sleep: async () => {
				sleeps++;
				if (sleeps === 2)
					await main(["sync", "stop"], testDeps(h.home, undefined));
				if (sleeps > 10) throw new Error("still watching");
			},
		});
		expect(await main(["import", "--file", board, "--watch"], d)).toBe(0);
		expect(d.stderr.join("\n")).toContain("Syncing was stopped");
	});

	it("mw-push sync stop, on the computer: stops, forgets the folders and the yes, tells Musterward", async () => {
		writeConfig(h.home, {
			board_file: board,
			board_sync: true,
			project_roots: [join(h.home, "Code")],
		});
		const d = testDeps(h.home, undefined);
		expect(await main(["sync", "stop"], d)).toBe(0);
		expect(d.stderr.join("\n")).toMatch(
			/Step 1 of 2: Stop keeping the work file in sync/,
		);
		expect(readConfig(h.home).board_sync).toBe(false);
		expect(readConfig(h.home).project_roots).toBeUndefined();
		expect(reports().at(-1)?.work_file).toMatchObject({ syncing: false });
	});

	it("service install --board keeps the file in the config, not in the background helper's arguments", async () => {
		const d = testDeps(h.home, undefined, {
			platform: "darwin",
			uid: 501,
			run: async () => ({ code: 0, stdout: "" }),
		});
		expect(
			await main(["service", "install", "--board", board, "--yes"], d),
		).toBe(0);
		const plist = readFileSync(plistPath(h.home), "utf8");
		expect(plist).not.toContain("--board");
		expect(plist).not.toContain("board.json");
		expect(readConfig(h.home)).toMatchObject({
			board_file: board,
			board_sync: true,
		});
	});
});

describe("bringing in past work is asked about every time", () => {
	it("after a yes and Stop syncing, the next request asks the person at the computer again", async () => {
		writeConfig(h.home, { board_file: board, board_sync: false });
		requests.push({
			id: "55555555-5555-4555-8555-555555555555",
			kind: "history_import",
		});
		await main(["sync"], typing(["y"]));
		expect(readConfig(h.home).board_sync).toBe(true);
		await main(["sync", "stop"], testDeps(h.home, undefined));
		requests.push({
			id: "66666666-6666-4666-8666-666666666666",
			kind: "history_import",
		});
		// Nobody answers this time: nothing is brought in, and Musterward hears
		// that it waits for the person at the computer.
		const d = typing([]);
		await main(["sync"], d);
		expect(readConfig(h.home).board_sync).toBe(false);
		const last = stub.requests.filter((r) => r.json?.request_updates).at(-1)
			?.json?.request_updates as Array<{ id: string; state: string }>;
		expect(last?.[0]).toMatchObject({
			id: "66666666-6666-4666-8666-666666666666",
			state: "asked",
		});
	});
});

describe("old heartbeat-only hooks are reported", () => {
	it("the report says which tools have an earlier helper's hooks", async () => {
		const settings = join(h.home, ".claude", "settings.json");
		mkdirSync(join(h.home, ".claude"), { recursive: true });
		writeFileSync(settings, "{}\n");
		writeFileSync(
			join(h.home, ".musterward", "hooks.json"),
			JSON.stringify({
				v: 1,
				tools: {
					"claude-code": {
						files: [
							{
								path: settings,
								created: false,
								json: [
									{
										event: "Stop",
										command: "mw-push send --heartbeat --tool claude-code",
									},
								],
							},
						],
					},
				},
			}),
		);
		await main(["sync"], testDeps(h.home, undefined));
		expect(reports().at(-1)?.hooks_outdated).toEqual({ "claude-code": true });
	});
});

describe("a yes stored by an earlier helper", () => {
	it("is not honoured for bringing in past work", async () => {
		writeConfig(h.home, {
			board_file: board,
			board_sync: false,
			pairing_id: "0190a000-0000-7000-8000-0000000000aa",
		});
		// As an earlier helper wrote it: a v2 record that remembered it.
		writeFileSync(
			join(h.home, ".musterward", "approvals.json"),
			JSON.stringify({
				v: 2,
				pairing: "0190a000-0000-7000-8000-0000000000aa",
				kinds: ["history_import", "hooks_install"],
			}),
		);
		expect([...approvedKinds(h.home)]).toEqual(["hooks_install"]);
		requests.push({
			id: "77777777-7777-4777-8777-777777777777",
			kind: "history_import",
		});
		await main(["sync"], typing([]));
		expect(readConfig(h.home).board_sync).toBe(false);
		const last = stub.requests.filter((r) => r.json?.request_updates).at(-1)
			?.json?.request_updates as Array<{ state: string }>;
		expect(last?.[0]?.state).toBe("asked");
	});
});

describe("an updated helper starts again", () => {
	it("the background helper stops with an error code when its files were updated, so macOS starts the new version", async () => {
		const versions = ["0.1.0", "0.1.0", "0.2.0"];
		let sleeps = 0;
		const d = testDeps(h.home, undefined, {
			version: () => versions.shift() ?? "0.2.0",
			sleep: async () => {
				sleeps++;
				if (sleeps > 5) throw new Error("still running");
			},
		});
		expect(await main(["sync", "--watch"], d)).toBe(1);
		const log = readFileSync(
			join(h.home, ".musterward", "activity.log"),
			"utf8",
		);
		expect(log).toContain("starts again with the new version");
	});
});

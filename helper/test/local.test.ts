import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { readConfig, writeConfig } from "../src/config.ts";
import { main } from "../src/index.ts";
import { journalDir, readJournal } from "../src/journal.ts";
import { initKey } from "../src/keys.ts";
import { listSpool } from "../src/spool.ts";
import {
	allFiles,
	read,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * Local mode: with no account, updates stay on this computer and nothing is
 * requested. `fetch` throws in every test here that is not connected.
 */

let h: { home: string; cleanup: () => void };
beforeEach(() => {
	h = tempHome();
});
afterEach(() => h.cleanup());

function deps(over: Partial<TestDeps> = {}): TestDeps {
	return testDeps(h.home, undefined, {
		fetch: async () => {
			throw new Error("local mode made a request");
		},
		gitBranch: async () => "feat/search",
		gitRemote: async () => "github.com/acme/web",
		timeZone: "Australia/Sydney",
		...over,
	});
}
const kept = () => readJournal(h.home, Date.now() + 60_000).events;
const SEND = ["send", "--stage", "development", "--status", "on_track"];

describe("with no account", () => {
	it("keeps an update on this computer, with no key and no request", async () => {
		const d = deps();
		expect(await main([...SEND, "--note", "Index built"], d)).toBe(0);
		expect(d.stdout).toEqual([]);
		expect(d.stderr).toEqual([]);
		expect(kept()).toMatchObject([
			{
				kind: "workstream.update",
				workstream: "feat-search",
				repository: "github.com/acme/web",
				data: { note: "Index built" },
			},
		]);
		expect(listSpool(d)).toEqual([]);
		const log = allFiles(join(h.home, ".musterward", "log"))
			.map(read)
			.join("");
		expect(log).toContain('"journalled"');
		// Said in the activity log, and never queued for a later upload.
		const act = new Activity(h.home, Date.now);
		expect(act.recent().at(-1)?.summary).toBe(
			"Wrote a status to this computer's local board",
		);
		expect(act.pending()).toEqual([]);
	});

	it("refuses a secret as a send would, and keeps nothing", async () => {
		const d = deps();
		const note = `key sk_${"live"}_${"a1B2c3D4".repeat(4)}`;
		expect(await main([...SEND, "--note", note], d)).toBe(2);
		expect(d.stderr.join(" ")).toContain("looks like it holds a secret");
		expect(kept()).toEqual([]);
		for (const f of allFiles(h.home)) expect(read(f)).not.toContain("a1B2c3D4");
	});

	it("keeps a session's moments, spaced out as they are when sent", async () => {
		for (const m of ["start", "turn", "end"])
			expect(await main(["session", m, "--tool", "claude-code"], deps())).toBe(
				0,
			);
		expect(
			kept().map((e) => e.kind === "session.status" && e.data.moment),
		).toEqual(["start", "end"]);
	});

	it("makes nothing of a session on the main branch", async () => {
		const d = deps({ gitBranch: async () => "main" });
		expect(await main(["session", "start"], d)).toBe(0);
		expect(kept()).toEqual([]);
	});

	it("prints an update instead of keeping it with --dry-run", async () => {
		const d = deps();
		expect(await main([...SEND, "--dry-run"], d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toMatchObject({
			workstream: "feat-search",
		});
		expect(existsSync(journalDir(h.home))).toBe(false);
	});

	it("says nothing from any hook, on or off", async () => {
		for (const local of ["on", "off"] as const) {
			writeConfig(h.home, { local });
			for (const argv of [
				["check"],
				["spool", "--flush"],
				["session", "turn", "--tool", "claude-code"],
				["ask", "--hook", "claude-code"],
				["ask", "--hook", "claude-code", "--answered-here"],
				["answers", "--hook", "codex"],
			]) {
				const d = deps();
				expect([argv, await main(argv, d)]).toEqual([argv, 0]);
				expect([argv, d.stdout, d.stderr]).toEqual([argv, [], []]);
			}
		}
	});

	it("keeps nothing once turned off, and says what a send needs", async () => {
		expect(await main(["local", "off"], deps())).toBe(0);
		const d = deps();
		expect(await main(SEND, d)).toBe(2);
		expect(d.stderr[0]).toContain("A key id is needed");
		expect(await main(["session", "start"], deps())).toBe(0);
		expect(kept()).toEqual([]);
		expect(await main(["local", "on"], deps())).toBe(0);
		expect(await main(SEND, deps())).toBe(0);
		expect(kept()).toHaveLength(1);
	});

	it("treats half a connection as a mistake to fix, not as local", async () => {
		for (const d of [
			deps({ env: { MW_INGEST_ORIGIN: "https://ingest.example.test" } }),
			deps({ env: { MW_KEY_ID: "mwk_x" } }),
		]) {
			expect(await main(SEND, d)).toBe(2);
			expect(d.stderr.length).toBeGreaterThan(0);
		}
		expect(await main([...SEND, "--key-id", "mwk_x"], deps())).toBe(2);
		expect(existsSync(journalDir(h.home))).toBe(false);
	});
});

describe("mw-push board", () => {
	it("says how to begin when there is nothing yet", async () => {
		const d = deps();
		expect(await main(["board"], d)).toBe(0);
		expect(d.stdout).toEqual([]);
		expect(d.stderr.join(" ")).toContain("mw-push hooks install");
	});

	it("shows the work, offers sharing only in a terminal, and writes nothing", async () => {
		await main(["session", "start", "--tool", "claude-code"], deps());
		await main([...SEND, "--note", "Index built"], deps());
		const before = allFiles(h.home).map((f) => [f, statSync(f).mtimeMs]);
		const tty = deps({ columns: () => 80 });
		expect(await main(["board"], tty)).toBe(0);
		expect(tty.stdout.join("\n")).toContain("Search");
		expect(tty.stdout.join("\n")).toContain("\u001b[");
		expect(tty.stdout.join("\n")).toContain("mw-push connect");
		for (const d of [
			deps(),
			deps({ columns: () => 80, env: { NO_COLOR: "1" } }),
		]) {
			expect(await main(["board"], d)).toBe(0);
			expect(d.stdout.join("\n")).not.toContain("\u001b[");
		}
		const piped = deps();
		await main(["board"], piped);
		expect(piped.stdout.slice(0, 3)).toEqual([
			"github.com/acme/web",
			"  Search",
			"    On track · development",
		]);
		expect(piped.stdout.join("\n")).not.toContain("mw-push connect");
		expect(allFiles(h.home).map((f) => [f, statSync(f).mtimeMs])).toEqual(
			before,
		);
	});

	it("gives the same rows as JSON, and one repository when named", async () => {
		await main(SEND, deps());
		await main(SEND, deps({ gitRemote: async () => "github.com/acme/api" }));
		const d = deps({ columns: () => 80 });
		expect(await main(["board", "--json", "--repo", "api"], d)).toBe(0);
		const v = JSON.parse(d.stdout.join(""));
		expect(v).toMatchObject({ v: 1, skipped: 0 });
		expect(
			v.workstreams.map((r: { repository: string }) => r.repository),
		).toEqual(["github.com/acme/api"]);
	});
});

describe("hooks install with no account", () => {
	it("says nothing is sent, and tells nobody", async () => {
		const d = deps();
		const argv = ["hooks", "install", "--tool", "claude-code", "--yes"];
		await main(argv, d);
		const said = d.stderr.join("\n");
		expect(said).toContain("nothing is sent anywhere");
		expect(said).not.toContain("Tell Musterward");
		expect(said).not.toContain("it tells Musterward the repository");
		// Nothing it did waits to be uploaded after connecting.
		expect(new Activity(h.home, Date.now).pending()).toEqual([]);
		expect(new Activity(h.home, Date.now).recent().length).toBeGreaterThan(0);
	});
});

describe("mw-push local", () => {
	it("says whether it is on and where the journal is", async () => {
		const d = deps();
		expect(await main(["local"], d)).toBe(0);
		expect(d.stdout.join("\n")).toContain("Local mode is on");
		expect(d.stdout.join("\n")).toContain("~/.musterward/journal (0 KB)");
		expect(await main(["local", "sideways"], deps())).toBe(2);
	});

	it("clears the journal only after a yes", async () => {
		await main([...SEND, "--note", "Private words"], deps());
		expect(await main(["local", "clear"], deps())).toBe(1);
		expect(
			await main(["local", "clear"], deps({ confirm: async () => false })),
		).toBe(1);
		expect(kept()).toHaveLength(1);
		expect(await main(["local", "clear", "--yes"], deps())).toBe(0);
		expect(kept()).toEqual([]);
		expect(readConfig(h.home)).toEqual({});
		// Nor anywhere else the helper writes.
		for (const f of allFiles(h.home))
			expect(read(f)).not.toContain("Private words");
	});
});

describe("a computer that is, or was, connected", () => {
	const origin = "https://ingest.example.test";
	const NEEDS = "A key id is needed";

	it("sends new updates and never what the local board held", async () => {
		await main([...SEND, "--note", "Kept at home"], deps());
		const r = await initKey(deps(), "musterward", "file");
		if (!r.ok) throw new Error("no key");
		const stub = await startStub(r.publicKeyB64);
		try {
			stub.respond((q) =>
				q.path === "/v1/pair/poll"
					? { status: 200, body: '{"state":"approved","key_id":"mwk_new"}' }
					: { status: 202 },
			);
			const d = () =>
				deps({ fetch: globalThis.fetch, confirm: async () => true });
			const argv = ["connect", "ABCD-2345", "--ingest", stub.origin];
			expect(await main([...argv, "--store", "file"], d())).toBe(0);
			expect(await main([...SEND, "--note", "after"], d())).toBe(0);
			expect(stub.requests.at(-1)?.json?.data).toMatchObject({ note: "after" });
			expect(stub.requests.map((q) => q.body).join("")).not.toContain(
				"Kept at home",
			);
			expect(kept()).toHaveLength(1);
		} finally {
			await stub.close();
		}
	});

	it("says what is wrong when its settings cannot be read", async () => {
		writeConfig(h.home, { key_id: "mwk_live", ingest_origin: origin });
		writeFileSync(join(h.home, ".musterward", "config.json"), '{"key_id":');
		for (const argv of [SEND, ["check"]]) {
			const d = deps();
			expect(await main(argv, d)).toBeGreaterThan(0);
			expect(d.stderr[0]).toContain(NEEDS);
		}
		const on = deps();
		expect(await main(["local", "on"], on)).toBe(1);
		expect(on.stderr[0]).toContain("cannot be read");
		expect(read(join(h.home, ".musterward", "config.json"))).toBe('{"key_id":');
		expect(kept()).toEqual([]);
	});

	it("does not turn local in silence when its workspace disconnects it", async () => {
		// What a disconnection leaves behind.
		writeConfig(h.home, { key_id: "", label: "", ingest_origin: origin });
		const d = deps();
		expect(await main(SEND, d)).toBe(2);
		expect(d.stderr[0]).toContain(NEEDS);
		const state = deps();
		await main(["local"], state);
		expect(state.stdout[0]).toContain("connection is not complete");
		expect(await main(["local", "on"], deps())).toBe(0);
		expect(await main(SEND, deps())).toBe(0);
		expect(kept()).toHaveLength(1);
	});

	it("forgets an earlier local on when its workspace disconnects it", async () => {
		const r = await initKey(deps(), "musterward", "file");
		if (!r.ok) throw new Error("no key");
		const stub = await startStub(r.publicKeyB64);
		try {
			writeConfig(h.home, {
				key_id: "mwk_live",
				label: "musterward",
				ingest_origin: stub.origin,
				local: "on",
			});
			stub.respond(() => ({ status: 410 }));
			const s = deps({ fetch: globalThis.fetch });
			await main(["sync"], s);
			expect(s.stderr.join(" ")).toContain("was disconnected");
			const d = deps();
			expect(await main(SEND, d)).toBe(2);
			expect(d.stderr[0]).toContain(NEEDS);
			expect(kept()).toEqual([]);
		} finally {
			await stub.close();
		}
	});

	it("still removes old months when a session starts", async () => {
		const old = join(journalDir(h.home), "2020-01.jsonl");
		mkdirSync(journalDir(h.home), { recursive: true });
		writeFileSync(old, "x\n");
		writeConfig(h.home, { ingest_origin: origin });
		await main(["session", "start"], deps());
		expect(existsSync(old)).toBe(false);
	});
});

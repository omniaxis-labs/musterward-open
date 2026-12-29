import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { planNote } from "../src/agent-note.ts";
import { writeConfig } from "../src/config.ts";
import { detectTools } from "../src/facts.ts";
import {
	hooksOutdated,
	hooksState,
	install,
	planInstall,
	remove,
} from "../src/hooks.ts";
import { main } from "../src/index.ts";
import { initKey } from "../src/keys.ts";
import { approvedKinds } from "../src/requests.ts";
import { parseHookInput } from "../src/session.ts";
import {
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * Grok Build (Cursor until November 2026: it keeps the ~/.cursor folder) and
 * Antigravity: their hook files, what their hooks are given, and that a yes
 * given for other tools does not reach them.
 */

let h: { home: string; cleanup: () => void };
let project: string;

beforeEach(() => {
	h = tempHome();
	project = realpathSync(mkdtempSync(join(tmpdir(), "mw-push-project-")));
});
afterEach(() => {
	h.cleanup();
	rmSync(project, { recursive: true, force: true });
});

const hd = () => ({
	home: h.home,
	activity: new Activity(h.home, Date.now),
	now: Date.now,
});
const FILES = {
	"grok-build": [".cursor", "hooks.json"],
	antigravity: [".gemini", "config", "hooks.json"],
} as const;
const fileOf = (t: keyof typeof FILES) => join(h.home, ...FILES[t]);
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const put = (p: string, v: unknown) => {
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(
		p,
		typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`,
	);
};

describe("finding the tools", () => {
	const found = () =>
		detectTools({ ...testDeps(h.home, undefined), activity: hd().activity });

	it("finds Grok Build by either of its folders, and Antigravity by its own", () => {
		expect(found()).toEqual([]);
		mkdirSync(join(h.home, ".cursor"));
		expect(found()).toEqual(["grok-build"]);
		rmSync(join(h.home, ".cursor"), { recursive: true });
		mkdirSync(join(h.home, ".grok"));
		mkdirSync(join(h.home, ".gemini", "antigravity-cli"), { recursive: true });
		expect(found()).toEqual(["grok-build", "antigravity"]);
	});

	it("does not take another tool's ~/.gemini folder for Antigravity", () => {
		mkdirSync(join(h.home, ".gemini"));
		expect(found()).toEqual([]);
	});
});

describe("Grok Build's hooks", () => {
	it("are flat entries in a version 1 file, and the file goes again", () => {
		install(hd(), "grok-build");
		const j = readJson(fileOf("grok-build"));
		expect(j.version).toBe(1);
		expect(Object.keys(j.hooks).sort()).toEqual([
			"sessionEnd",
			"sessionStart",
			"stop",
			"subagentStop",
		]);
		expect(j.hooks.sessionStart).toEqual([
			{
				command: expect.stringContaining("session start --tool grok-build"),
				timeout: 15,
			},
		]);
		expect(hooksState(h.home)["grok-build"]).toBe(true);
		expect(hooksOutdated(h.home, "grok-build")).toBe(false);
		remove(hd(), "grok-build");
		expect(existsSync(fileOf("grok-build"))).toBe(false);
	});
});

describe("Antigravity's hooks", () => {
	it("sit under a name of their own, with no session end, which it does not have", () => {
		install(hd(), "antigravity");
		const j = readJson(fileOf("antigravity"));
		expect(Object.keys(j)).toEqual(["musterward"]);
		expect(Object.keys(j.musterward).sort()).toEqual(["SessionStart", "Stop"]);
		expect(j.musterward.Stop).toEqual([
			{
				type: "command",
				command: expect.stringContaining("session turn --tool antigravity"),
				timeout: 15,
			},
		]);
		remove(hd(), "antigravity");
		expect(existsSync(fileOf("antigravity"))).toBe(false);
	});
});

describe.each([
	[
		"grok-build",
		{ version: 1, hooks: { stop: [{ command: "./mine", matcher: "x" }] } },
	],
	["grok-build", { hooks: { stop: [{ command: "./mine" }] } }],
	[
		"antigravity",
		{
			"my-lint": {
				PostToolUse: [{ matcher: "", hooks: [{ command: "./lint" }] }],
			},
			musterward: { enabled: false, Stop: [{ command: "./mine" }] },
		},
	],
] as const)("a person's own %s hooks", (tool, before) => {
	it("stay, installing twice adds nothing, and removing puts the file back", () => {
		put(fileOf(tool), before);
		const changes = install(hd(), tool);
		expect(changes.length).toBeGreaterThan(0);
		const once = readFileSync(fileOf(tool), "utf8");
		expect(once).toContain("./mine");
		expect(install(hd(), tool)).toEqual([]);
		expect(readFileSync(fileOf(tool), "utf8")).toBe(once);
		remove(hd(), tool);
		// A version the helper added stays while a person's hooks need it.
		expect(readJson(fileOf(tool))).toEqual(
			tool === "grok-build" ? { version: 1, ...before } : before,
		);
	});
});

describe("a hook file broken by hand after the hooks went in", () => {
	it("is left alone and said so, and the hooks come out once it is mended", async () => {
		install(hd(), "grok-build");
		const good = readFileSync(fileOf("grok-build"), "utf8");
		writeFileSync(fileOf("grok-build"), `${good}}`);
		const d = testDeps(h.home, undefined);
		expect(await main(["hooks", "remove", "--yes"], d)).toBe(1);
		expect(d.stderr.join("\n")).toMatch(/Grok Build.*still/);
		expect(d.stderr.join("\n")).not.toContain("The hooks are out");
		expect(hooksState(h.home)["grok-build"]).toBe(true);
		writeFileSync(fileOf("grok-build"), good);
		expect(
			await main(["hooks", "remove", "--yes"], testDeps(h.home, undefined)),
		).toBe(0);
		expect(existsSync(fileOf("grok-build"))).toBe(false);
	});
});

describe("a hook file that cannot be read as expected", () => {
	it.each([
		["grok-build", "{ not json"],
		["grok-build", { version: 1, hooks: { stop: "./mine" } }],
		["grok-build", { version: 1, hooks: ["./mine"] }],
		["antigravity", { musterward: "mine" }],
		["antigravity", { musterward: { Stop: { command: "./mine" } } }],
	] as const)("is left alone (%s)", (tool, content) => {
		put(fileOf(tool), content);
		const was = readFileSync(fileOf(tool), "utf8");
		expect(planInstall(h.home, tool)[0]?.text).toContain("left alone");
		expect(install(hd(), tool)).toEqual([]);
		expect(readFileSync(fileOf(tool), "utf8")).toBe(was);
		expect(hooksState(h.home)[tool]).toBe(false);
	});
});

describe("installing into a file that cannot be read", () => {
	it("does not say live updates are on", async () => {
		put(fileOf("grok-build"), "{ not json");
		const d = testDeps(h.home, undefined);
		expect(await main(["hooks", "install", "--yes"], d)).toBe(1);
		expect(d.stderr.join("\n")).not.toContain("Live updates are on");
		expect(d.stderr.join("\n")).toContain("Not added to Grok Build");
	});
});

describe("hooks changed by hand to another form", () => {
	it.each([
		["one event", { stop: { was: "a list" } }],
		["the whole section", "mine"],
	])("keep their record until they can come out (%s)", (_, changed) => {
		install(hd(), "grok-build");
		const good = readJson(fileOf("grok-build"));
		put(fileOf("grok-build"), {
			...good,
			hooks:
				typeof changed === "string" ? changed : { ...good.hooks, ...changed },
		});
		remove(hd(), "grok-build");
		expect(hooksState(h.home)["grok-build"]).toBe(true);
		put(fileOf("grok-build"), {
			version: 1,
			hooks: { stop: good.hooks.stop },
		});
		remove(hd(), "grok-build");
		expect(hooksState(h.home)["grok-build"]).toBe(false);
		expect(existsSync(fileOf("grok-build"))).toBe(false);
	});
});

describe("the agent note", () => {
	it("goes in Antigravity's instructions, and is not offered for Grok Build, which has no file for them", () => {
		expect(planNote(h.home, "antigravity")[0]?.file).toBe(
			"~/.gemini/GEMINI.md",
		);
		expect(planNote(h.home, "grok-build")).toEqual([]);
	});
});

describe("parseHookInput, for the other tools", () => {
	it("reads Grok Build's workspace folder and says which tool it was", () => {
		expect(
			parseHookInput(
				JSON.stringify({
					conversation_id: "c-1",
					session_id: "c-1",
					cursor_version: "3.35.11",
					workspace_roots: [project, "/elsewhere"],
					user_email: "someone@example.test",
				}),
			),
		).toEqual({ session: "c-1", cwd: project, tool: "grok-build" });
	});

	it("reads a conversation id where there is no session id, and Antigravity's names", () => {
		expect(parseHookInput(JSON.stringify({ conversation_id: "c-2" }))).toEqual({
			session: "c-2",
		});
		expect(
			parseHookInput(
				JSON.stringify({ conversationId: "c-3", workspacePaths: [project] }),
			),
		).toEqual({ session: "c-3", cwd: project });
		expect(
			parseHookInput(
				JSON.stringify({
					conversationId: "c-3",
					cwd: project,
					workspacePaths: ["/elsewhere"],
				}),
			),
		).toEqual({ session: "c-3", cwd: project });
	});

	it("looks past an empty id or folder to the next one", () => {
		expect(
			parseHookInput(
				JSON.stringify({
					session_id: "",
					conversation_id: "c-4",
					cwd: "",
					workspace_roots: [project],
				}),
			),
		).toEqual({ session: "c-4", cwd: project });
	});

	it("leaves out folders it cannot trust", () => {
		for (const workspace_roots of [
			["rel"],
			[7],
			"x",
			[],
			[join(project, "gone")],
		])
			expect(parseHookInput(JSON.stringify({ workspace_roots }))).toEqual({});
	});
});

describe("mw-push session, as the other tools' hook", () => {
	let stub: Stub;
	beforeEach(async () => {
		const r = await initKey(testDeps(h.home, undefined), "musterward", "file");
		if (!r.ok) throw new Error("no key");
		stub = await startStub(r.publicKeyB64);
		writeConfig(h.home, {
			key_id: "mwk_live",
			label: "musterward",
			ingest_origin: stub.origin,
		});
	});
	afterEach(() => stub.close());

	const deps = (input: unknown, folders: (string | undefined)[] = []) =>
		testDeps(h.home, undefined, {
			hookInput: async () => JSON.stringify(input),
			gitBranch: async (cwd?: string) => {
				folders.push(cwd);
				return "feat/search-page";
			},
		});

	it.each([
		[
			"grok-build",
			{ session_id: "s-1", cursor_version: "3", workspace_roots: ["@"] },
		],
		["antigravity", { conversationId: "s-1", workspacePaths: ["@"] }],
	])(
		"reports %s in the session's folder and answers with an empty object",
		async (tool, input) => {
			const folders: (string | undefined)[] = [];
			const d = deps(
				JSON.parse(JSON.stringify(input).replace("@", project)),
				folders,
			);
			expect(await main(["session", "turn", "--tool", tool], d)).toBe(0);
			expect(stub.requests[0]?.json).toMatchObject({
				kind: "session.status",
				source: { tool, session: "s-1" },
			});
			expect(stub.requests[0]?.body).not.toContain(project);
			expect(folders[0]).toBe(project);
			expect(d.stdout).toEqual(["{}"]);
		},
	);

	it("answers with an empty object even when there is nothing to say", async () => {
		const d = deps({});
		d.gitBranch = async () => "main";
		expect(await main(["session", "turn", "--tool", "antigravity"], d)).toBe(0);
		expect(stub.requests).toEqual([]);
		expect(d.stdout).toEqual(["{}"]);
	});

	it("names Grok Build when it runs Claude Code's hooks, and does not send the same turn twice", async () => {
		const input = {
			session_id: "s-9",
			cursor_version: "3.35.11",
			workspace_roots: [project],
		};
		const asClaude = deps(input);
		await main(["session", "turn", "--tool", "claude-code"], asClaude);
		await main(["session", "turn", "--tool", "grok-build"], deps(input));
		expect(stub.requests).toHaveLength(1);
		expect(stub.requests[0]?.json).toMatchObject({
			source: { tool: "grok-build", session: "s-9" },
		});
		// Claude Code's own hooks still print nothing.
		expect(asClaude.stdout).toEqual([]);
	});

	it("sends a turn once when both tools' hooks run at the same moment", async () => {
		const input = {
			session_id: "s-9",
			cursor_version: "3.35.11",
			workspace_roots: [project],
		};
		await Promise.all(
			["claude-code", "grok-build", "grok-build"].map((tool) =>
				main(["session", "turn", "--tool", tool], deps(input)),
			),
		);
		expect(stub.requests).toHaveLength(1);
	});

	it("does not wait for ever on a run that died half way", async () => {
		const input = { session_id: "s-9", workspace_roots: [project] };
		await main(["session", "turn", "--tool", "grok-build"], deps(input));
		const cache = join(h.home, ".musterward", "cache");
		const [sent] = readdirSync(cache).filter((n) => n.endsWith(".json"));
		const claim = join(cache, `${sent?.slice(0, -5)}-turn.claim`);
		rmSync(join(cache, sent as string));
		writeFileSync(claim, "");
		await main(["session", "turn", "--tool", "grok-build"], deps(input));
		expect(stub.requests).toHaveLength(1);
		// Left behind, or made before the clock was set back.
		const old = new Date(Date.now() + 120_000);
		utimesSync(claim, old, old);
		await main(["session", "turn", "--tool", "grok-build"], deps(input));
		expect(stub.requests).toHaveLength(2);
		expect(existsSync(claim)).toBe(false);
	});
});

describe("mw-push session, when things go wrong", () => {
	it("never exits 2, which a tool may take as block", async () => {
		writeConfig(h.home, {
			key_id: "mwk_live",
			label: "musterward",
			ingest_origin: "http://127.0.0.1:9",
		});
		for (const tool of ["claude-code", "grok-build", "antigravity"])
			expect(
				await main(
					["session", "start", "--tool", tool],
					// No key was ever made.
					testDeps(h.home, undefined, { gitBranch: async () => "feat/a-b" }),
				),
				tool,
			).toBe(1);
	});
});

describe("mw-push hooks install", () => {
	it("says which tools it looked for when it finds none, and names them in --tool", async () => {
		const d = testDeps(h.home, undefined);
		expect(await main(["hooks", "install"], d)).toBe(0);
		expect(d.stderr.join("\n")).toMatch(
			/Claude Code, Codex, Grok Build \(formerly Cursor\) or Antigravity/,
		);
		const bad = testDeps(h.home, undefined);
		expect(await main(["hooks", "install", "--tool", "cursor"], bad)).toBe(2);
		expect(bad.stderr.join("\n")).toContain("grok-build");
	});
});

describe("a yes given before a tool was there", () => {
	let stub: Stub;
	beforeEach(async () => {
		const r = await initKey(testDeps(h.home, undefined), "musterward", "file");
		if (!r.ok) throw new Error("no key");
		stub = await startStub(r.publicKeyB64);
		writeConfig(h.home, {
			key_id: "mwk_live",
			label: "musterward",
			ingest_origin: stub.origin,
		});
		let n = 0;
		stub.respond((r) => ({
			status: 200,
			body: JSON.stringify({
				ok: true,
				requests: r.json?.request_updates
					? []
					: [
							{
								id: `11111111-1111-4111-8111-${String(++n).padStart(12, "0")}`,
								kind: "hooks_install",
								params: {},
							},
						],
			}),
		}));
		mkdirSync(join(h.home, ".claude"));
	});
	afterEach(() => stub.close());

	const sync = async (answer: boolean): Promise<TestDeps> => {
		const d = testDeps(h.home, undefined, {
			confirm: async () => answer,
			run: async () => ({ code: 0, stdout: "0.1.0\n" }),
		});
		await main(["sync"], d);
		return d;
	};

	it("does not cover the new tool: it is asked about again", async () => {
		await sync(true);
		expect(hooksState(h.home)["claude-code"]).toBe(true);
		mkdirSync(join(h.home, ".cursor"));
		const no = await sync(false);
		expect(no.stderr.join("\n")).toContain("Musterward asks: Turn on live");
		expect(hooksState(h.home)["grok-build"]).toBe(false);
		expect(existsSync(fileOf("grok-build"))).toBe(false);
		// The first yes still stands for what it covered.
		expect([...approvedKinds(h.home)]).toEqual(["hooks_install"]);

		await sync(true);
		expect(hooksState(h.home)["grok-build"]).toBe(true);
		const later = await sync(false);
		expect(later.stderr.join("\n")).toContain("what you allowed before");
	});

	it("does not cover a tool that appears while the question is open", async () => {
		const late = testDeps(h.home, undefined, {
			confirm: async () => {
				mkdirSync(join(h.home, ".cursor"));
				return true;
			},
			run: async () => ({ code: 0, stdout: "0.1.0\n" }),
		});
		await main(["sync"], late);
		expect(hooksState(h.home)["claude-code"]).toBe(true);
		expect(hooksState(h.home)["grok-build"]).toBe(false);
		expect(existsSync(fileOf("grok-build"))).toBe(false);
	});

	it("names every tool in the part of the question a small dialog shows", async () => {
		for (const f of [".codex", ".cursor", ".gemini/antigravity-cli"])
			mkdirSync(join(h.home, f), { recursive: true });
		let dialog = "";
		const d = testDeps(h.home, undefined, {
			platform: "darwin",
			run: async (bin: string, args: string[]) => {
				if (bin === "osascript") dialog = args.join(" ");
				return { code: 1, stdout: "" };
			},
		});
		await main(["sync"], d);
		for (const name of ["Claude Code", "Codex", "Grok Build", "Antigravity"])
			expect(dialog).toContain(name);
	});

	it("an earlier helper's record covers Claude Code and Codex only", async () => {
		writeConfig(h.home, { pairing_id: "0190a000-0000-7000-8000-0000000000aa" });
		put(join(h.home, ".musterward", "approvals.json"), {
			v: 3,
			pairing: "0190a000-0000-7000-8000-0000000000aa",
			kinds: ["hooks_install"],
		});
		const d = await sync(false);
		expect(d.stderr.join("\n")).toContain("what you allowed before");
		mkdirSync(join(h.home, ".cursor"));
		await sync(false);
		expect(hooksState(h.home)["grok-build"]).toBe(false);
	});
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitBranch, writeConfig } from "../src/config.ts";
import { main } from "../src/index.ts";
import { initKey } from "../src/keys.ts";
import { parseHookInput } from "../src/session.ts";
import {
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * What a Claude Code hook is given on standard input (a JSON object with
 * session_id and cwd, among others): `mw-push session` names the session
 * in source.session, and reads the branch and repository of the folder the
 * session works in. Codex's notify gives its thread id the same way.
 */

let h: { home: string; cleanup: () => void };
let stub: Stub;
let project: string;

beforeEach(async () => {
	h = tempHome();
	project = mkdtempSync(join(tmpdir(), "mw-push-project-"));
	const r = await initKey(testDeps(h.home, undefined), "musterward", "file");
	if (!r.ok) throw new Error("no key");
	stub = await startStub(r.publicKeyB64);
	writeConfig(h.home, {
		key_id: "mwk_live",
		label: "musterward",
		ingest_origin: stub.origin,
	});
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
	rmSync(project, { recursive: true, force: true });
});

type Asked = { branch: (string | undefined)[]; remote: (string | undefined)[] };

function deps(input: string | null, asked: Asked): TestDeps {
	return testDeps(h.home, undefined, {
		hookInput: async () => input,
		gitBranch: async (cwd?: string) => {
			asked.branch.push(cwd);
			return "feat/helper-dashboard";
		},
		gitRemote: async (cwd?: string) => {
			asked.remote.push(cwd);
			return "github.com/acme/web-app";
		},
	});
}

const SESSION_ID = "9f1c2a7e-3b4d-4c5e-8f60-718293a4b5c6";

describe("parseHookInput", () => {
	it("takes a plain session id and an absolute folder that exists", () => {
		expect(
			parseHookInput(
				JSON.stringify({
					session_id: SESSION_ID,
					cwd: project,
					hook_event_name: "SessionStart",
					transcript_path: "/somewhere/else.jsonl",
				}),
			),
		).toEqual({ session: SESSION_ID, cwd: project });
	});

	it("leaves out anything it cannot trust", () => {
		expect(parseHookInput("")).toEqual({});
		expect(parseHookInput("not json")).toEqual({});
		expect(parseHookInput("[1,2]")).toEqual({});
		expect(
			parseHookInput(
				JSON.stringify({
					session_id: "has spaces and; a semicolon",
					cwd: "relative/folder",
				}),
			),
		).toEqual({});
		expect(
			parseHookInput(
				JSON.stringify({
					session_id: "a".repeat(121),
					cwd: join(project, "gone"),
				}),
			),
		).toEqual({});
		expect(parseHookInput(JSON.stringify({ session_id: 42, cwd: 7 }))).toEqual(
			{},
		);
	});
});

describe("mw-push session, as a Claude Code hook", () => {
	it("names the session and reads git in the session's folder", async () => {
		const asked: Asked = { branch: [], remote: [] };
		const input = JSON.stringify({ session_id: SESSION_ID, cwd: project });
		expect(
			await main(
				["session", "start", "--tool", "claude-code"],
				deps(input, asked),
			),
		).toBe(0);
		expect(stub.requests[0]?.json).toMatchObject({
			kind: "session.status",
			workstream: "feat-helper-dashboard",
			repository: "github.com/acme/web-app",
			source: { tool: "claude-code", session: SESSION_ID },
		});
		expect(asked).toEqual({ branch: [project], remote: [project] });
		// The folder is used here only: it is never sent.
		expect(stub.requests[0]?.body).not.toContain(project);
	});

	it("works as before when there is no hook input", async () => {
		const asked: Asked = { branch: [], remote: [] };
		expect(
			await main(
				["session", "start", "--tool", "claude-code"],
				deps(null, asked),
			),
		).toBe(0);
		expect(stub.requests[0]?.json).toMatchObject({
			source: { tool: "claude-code", session: "" },
		});
		expect(asked).toEqual({ branch: [undefined], remote: [undefined] });
	});

	it("keeps --session when it is given, without reading the input", async () => {
		const asked: Asked = { branch: [], remote: [] };
		let read = false;
		const d = deps(null, asked);
		d.hookInput = async () => {
			read = true;
			return JSON.stringify({ session_id: SESSION_ID });
		};
		expect(
			await main(
				["session", "turn", "--tool", "claude-code", "--session", "mine"],
				d,
			),
		).toBe(0);
		expect(read).toBe(false);
		expect(stub.requests[0]?.json).toMatchObject({
			source: { session: "mine" },
		});
	});
});

/**
 * A desktop worktree session runs its hooks with the main checkout as the
 * current folder, while the session works in a worktree on its own branch,
 * so every turn and check would come through as `main`.
 * Real git here: the process folder is on main, the hook's cwd is a
 * worktree on a feature branch.
 */
describe("a hook run from the main checkout for a worktree session", () => {
	let checkout: string;
	let worktree: string;
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, { cwd, stdio: "pipe" });

	beforeEach(() => {
		checkout = realpathSync(project);
		git(checkout, "init", "-q", "-b", "main");
		git(
			checkout,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"first",
		);
		worktree = join(checkout, ".claude", "worktrees", "search-ranking");
		git(
			checkout,
			"worktree",
			"add",
			"-q",
			"-b",
			"fix/search-ranking",
			worktree,
		);
	});

	/** Git as the hook process sees it: no folder given means the checkout. */
	function worktreeDeps(input: string, remotes: (string | undefined)[]) {
		return testDeps(h.home, stub.origin, {
			hookInput: async () => input,
			gitBranch: (cwd?: string) => gitBranch(cwd ?? checkout),
			gitRemote: async (cwd?: string) => {
				remotes.push(cwd);
				return "github.com/acme/web-app";
			},
		});
	}

	it("sends the worktree's branch, not main, from mw-push session", async () => {
		expect(await gitBranch(checkout)).toBe("main");
		const remotes: (string | undefined)[] = [];
		const input = JSON.stringify({
			session_id: SESSION_ID,
			cwd: worktree,
			hook_event_name: "Stop",
		});
		expect(
			await main(
				["session", "turn", "--tool", "claude-code"],
				worktreeDeps(input, remotes),
			),
		).toBe(0);
		expect(stub.requests[0]?.json).toMatchObject({
			kind: "session.status",
			workstream: "fix-search-ranking",
			source: { tool: "claude-code", session: SESSION_ID },
		});
		expect(remotes).toEqual([worktree]);
	});

	it("asks about the worktree's branch, not main, from mw-push check", async () => {
		stub.respond(() => ({
			status: 200,
			body: JSON.stringify({ directive: "run", rank: 1, reason: null }),
		}));
		const remotes: (string | undefined)[] = [];
		const input = JSON.stringify({
			session_id: SESSION_ID,
			cwd: worktree,
			hook_event_name: "PreToolUse",
		});
		expect(await main(["check"], worktreeDeps(input, remotes))).toBe(0);
		expect(stub.requests[0]?.path).toMatch(
			/^\/v1\/directive\?workstream=fix-search-ranking(&|$)/,
		);
		expect(remotes).toEqual([worktree]);
	});

	it("check takes the workstream named, never the hook's folder, and reads its input once", async () => {
		stub.respond(() => ({
			status: 200,
			body: JSON.stringify({ directive: "run", rank: 1, reason: null }),
		}));
		let read = 0;
		const d = worktreeDeps("", []);
		d.hookInput = async () => {
			read += 1;
			return null;
		};
		expect(await main(["check", "--workstream", "checkout-flow"], d)).toBe(0);
		expect(read).toBe(1);
		expect(stub.requests).toHaveLength(1);
		expect(stub.requests[0]?.path).toMatch(
			/^\/v1\/directive\?workstream=checkout-flow(&|$)/,
		);
	});
});

describe("mw-push session for other callers", () => {
	it("never reads standard input unless it is a Claude Code hook", async () => {
		const asked: Asked = { branch: [], remote: [] };
		let read = false;
		const d = deps(null, asked);
		d.hookInput = async () => {
			read = true;
			return null;
		};
		expect(await main(["session", "turn", "--tool", "cli"], d)).toBe(0);
		expect(read).toBe(false);
	});
});

describe("mw-push send --codex", () => {
	it("names the Codex thread in source.session", async () => {
		const asked: Asked = { branch: [], remote: [] };
		expect(
			await main(
				[
					"send",
					"--codex",
					JSON.stringify({
						type: "agent-turn-complete",
						"thread-id": "thread_0a1b2c",
						"turn-id": "t1",
					}),
				],
				deps(null, asked),
			),
		).toBe(0);
		expect(stub.requests[0]?.json).toMatchObject({
			kind: "session.status",
			source: { tool: "codex", session: "thread_0a1b2c" },
			data: { moment: "turn" },
		});
	});
});

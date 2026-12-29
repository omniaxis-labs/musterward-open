import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { writeConfig } from "../src/config.ts";
import {
	claudePlan,
	hooksOutdated,
	install,
	planInstall,
	readManifest,
} from "../src/hooks.ts";
import { main } from "../src/index.ts";
import { initKey } from "../src/keys.ts";
import { helperCommand } from "../src/launcher.ts";
import { branchTitle, isMainBranch, SESSION_QUIET_MS } from "../src/session.ts";
import { listSpool, rejectedDir } from "../src/spool.ts";
import {
	deadOrigin,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * Live updates that say something: the hooks send the
 * branch's status when a session starts, finishes a turn or ends, for the
 * repository and branch it works in; cheap (at most every 10 minutes for a
 * turn), never on main, never in the agent's way (one short attempt, then
 * the spool).
 */

let h: { home: string; cleanup: () => void };
let stub: Stub;
let publicKey = "";

beforeEach(async () => {
	h = tempHome();
	const r = await initKey(testDeps(h.home, undefined), "musterward", "file");
	if (!r.ok) throw new Error("no key");
	publicKey = r.publicKeyB64;
	stub = await startStub(publicKey);
	writeConfig(h.home, {
		key_id: "mwk_live",
		label: "musterward",
		ingest_origin: stub.origin,
	});
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

function deps(
	over: Partial<TestDeps> & { clock?: { t: number } } = {},
): TestDeps {
	const clock = over.clock ?? { t: Date.now() };
	return testDeps(h.home, undefined, {
		gitBranch: async () => "feat/helper-dashboard",
		gitRemote: async () => "github.com/acme/web-app",
		now: () => clock.t,
		...over,
	});
}

describe("branchTitle", () => {
	it("turns a branch into a title in words, without the usual prefix", () => {
		expect(branchTitle("feat/helper-dashboard")).toBe("Helper dashboard");
		expect(branchTitle("fix/login_redirect.loop")).toBe("Login redirect loop");
		expect(branchTitle("checkout-port")).toBe("Checkout port");
		expect(branchTitle("claude/add-search")).toBe("Add search");
		// Too short to be a title on its own.
		expect(branchTitle("x")).toBe("Branch x");
		expect(branchTitle("feat/a")).toBe("Branch feat/a");
		expect(branchTitle("a".repeat(300))?.length).toBe(120);
	});

	it("counts and cuts whole characters, never half of one", () => {
		expect(branchTitle("feat/\u{1F680}")).toBe("Branch feat/\u{1F680}");
		const long = branchTitle(`feat/${"\u{1F680}".repeat(130)}`);
		expect(long).toBe("\u{1F680}".repeat(120));
	});

	it("knows the branches that are not a piece of work", () => {
		for (const b of ["main", "master", "trunk", "HEAD"])
			expect(isMainBranch(b)).toBe(true);
		expect(isMainBranch("feat/main-menu")).toBe(false);
	});
});

describe("mw-push session", () => {
	it("sends the branch's status for its repository, signed, with a title in words", async () => {
		const d = deps();
		expect(await main(["session", "start", "--tool", "claude-code"], d)).toBe(
			0,
		);
		expect(stub.requests).toHaveLength(1);
		const r = stub.requests[0];
		expect(r?.verified).toEqual({ ok: true });
		expect(r?.path).toBe("/v1/events");
		expect(r?.json).toMatchObject({
			kind: "session.status",
			workstream: "feat-helper-dashboard",
			repository: "github.com/acme/web-app",
			source: { tool: "claude-code", session: "" },
			data: {
				moment: "start",
				title: "Helper dashboard",
				branch: "feat/helper-dashboard",
			},
		});
		expect(d.stdout).toEqual([]);
	});

	it("sends a turn at most every 10 minutes, and a start or end at most once a minute", async () => {
		const clock = { t: Date.now() };
		const d = () => deps({ clock });
		// The clock moves ahead of the stub's, so it takes every request.
		stub.respond(() => ({ status: 202 }));
		await main(["session", "start", "--tool", "claude-code"], d());
		clock.t += 30_000;
		await main(["session", "turn", "--tool", "claude-code"], d());
		clock.t += 60_000;
		await main(["session", "turn", "--tool", "claude-code"], d());
		expect(stub.requests).toHaveLength(1);
		clock.t += SESSION_QUIET_MS.turn;
		await main(["session", "turn", "--tool", "claude-code"], d());
		expect(stub.requests).toHaveLength(2);
		await main(["session", "end", "--tool", "claude-code"], d());
		await main(["session", "end", "--tool", "claude-code"], d());
		expect(
			stub.requests.map((r) => (r.json?.data as { moment?: string })?.moment),
		).toEqual(["start", "turn", "end"]);
	});

	it("sends nothing on main or master, or outside a branch", async () => {
		for (const branch of ["main", "master", null]) {
			const d = deps({ gitBranch: async () => branch });
			expect(await main(["session", "turn", "--tool", "codex"], d)).toBe(0);
		}
		expect(stub.requests).toHaveLength(0);
	});

	it("tries once, briefly, and keeps the update in the spool when Musterward is away", async () => {
		writeConfig(h.home, { ingest_origin: await deadOrigin() });
		const d = deps();
		let calls = 0;
		const fetch: typeof globalThis.fetch = async (...a) => {
			calls++;
			return globalThis.fetch(...a);
		};
		const timeouts: number[] = [];
		const code = await main(["session", "turn", "--tool", "claude-code"], {
			...d,
			fetch,
			timeout: (ms) => {
				timeouts.push(ms);
				return AbortSignal.timeout(ms);
			},
		});
		expect(code).toBe(0);
		expect(calls).toBe(1);
		expect(d.sleeps).toEqual([]);
		expect(Math.max(...timeouts)).toBeLessThanOrEqual(3_000);
		expect(listSpool(d)).toHaveLength(1);
	});

	it("is never a reason to block: a problem is exit 1, and not being connected is silent", async () => {
		const notConnected = testDeps(join(h.home, "elsewhere"), undefined);
		expect(await main(["session", "turn"], notConnected)).toBe(0);
		expect(notConnected.stderr).toEqual([]);
		expect(notConnected.stdout).toEqual([]);
		expect(await main(["session", "pause"], deps())).toBe(1);
	});

	it("sends a short branch with a title, and tidies remembered moments a day old", async () => {
		const clock = { t: Date.now() };
		stub.respond(() => ({ status: 202 }));
		expect(
			await main(
				["session", "start", "--tool", "claude-code"],
				deps({ clock, gitBranch: async () => "x" }),
			),
		).toBe(0);
		expect(stub.requests[0]?.json).toMatchObject({
			workstream: "x",
			data: { title: "Branch x" },
		});
		const cache = join(h.home, ".musterward", "cache");
		expect(
			readdirSync(cache).filter((n) => n.startsWith("session-")),
		).toHaveLength(1);
		const old = join(cache, `session-${"0".repeat(32)}.json`);
		writeFileSync(old, "{}");
		utimesSync(
			old,
			new Date(clock.t - 2 * 86_400_000),
			new Date(clock.t - 2 * 86_400_000),
		);
		await main(["session", "start", "--tool", "claude-code"], deps({ clock }));
		expect(existsSync(old)).toBe(false);
	});

	it("is silent when the workspace's cap is reached, and waits the usual time before trying again", async () => {
		const clock = { t: Date.now() };
		stub.respond(() => ({
			status: 422,
			body: JSON.stringify({
				error: "auto_workstream_limit",
				message: "Too many open workstreams",
			}),
		}));
		const d = deps({ clock });
		expect(await main(["session", "turn", "--tool", "claude-code"], d)).toBe(0);
		expect(d.stderr).toEqual([]);
		expect(d.stdout).toEqual([]);
		expect(listSpool(d)).toHaveLength(0);
		expect(listSpool(d, rejectedDir(h.home))).toHaveLength(0);
		clock.t += 60_000;
		await main(["session", "turn", "--tool", "claude-code"], deps({ clock }));
		expect(stub.requests).toHaveLength(1);
	});

	it("names Musterward's reason when it refuses an update someone sent", async () => {
		stub.respond(() => ({
			status: 422,
			body: JSON.stringify({ error: "title_required" }),
		}));
		const d = deps();
		expect(
			await main(["send", "--stage", "development", "--status", "on_track"], d),
		).toBe(1);
		expect(d.stderr.join("\n")).toContain("a new workstream needs a title");
		expect(d.stderr.join("\n")).not.toContain("secret-shaped");
	});

	it("names the workstream from its branch when the first update for it has no title", async () => {
		stub.respond((r) =>
			(r.json?.data as Record<string, unknown> | undefined)?.title
				? { status: 202 }
				: { status: 422, body: JSON.stringify({ error: "title_required" }) },
		);
		const d = deps();
		expect(
			await main(["send", "--stage", "testing", "--status", "on_track"], d),
		).toBe(0);
		expect(stub.requests).toHaveLength(2);
		const [first, second] = stub.requests.map((r) => r.json);
		expect(first?.data).toEqual({ stage: "testing", status: "on_track" });
		expect(second?.data).toEqual({
			stage: "testing",
			status: "on_track",
			title: branchTitle("feat/helper-dashboard"),
		});
		expect(second?.event_id).not.toBe(first?.event_id);
		expect(listSpool(d)).toHaveLength(0);
		expect(listSpool(d, rejectedDir(h.home))).toHaveLength(0);
	});

	it("sends no title to a workstream Musterward already knows, so a person's title stands", async () => {
		const d = deps();
		expect(
			await main(["send", "--stage", "testing", "--status", "on_track"], d),
		).toBe(0);
		expect(stub.requests).toHaveLength(1);
		expect(stub.requests[0]?.json?.data).toEqual({
			stage: "testing",
			status: "on_track",
		});
	});

	it("keeps its own --title and does not resend when that is refused", async () => {
		stub.respond(() => ({
			status: 422,
			body: JSON.stringify({ error: "title_required" }),
		}));
		const d = deps();
		expect(
			await main(
				[
					"send",
					"--title",
					"Mine",
					"--stage",
					"testing",
					"--status",
					"on_track",
				],
				d,
			),
		).toBe(1);
		expect(stub.requests).toHaveLength(1);
	});

	it("shows the exact request with --dry-run and sends nothing", async () => {
		const d = deps();
		expect(
			await main(["session", "end", "--tool", "claude-code", "--dry-run"], d),
		).toBe(0);
		expect(stub.requests).toHaveLength(0);
		expect(d.stdout.join("\n")).toContain('"kind":"session.status"');
		expect(d.stdout.join("\n")).toContain('"moment":"end"');
	});
});

describe("the hooks send the branch's status", () => {
	const argv = ["/usr/local/bin/node", "/x/bin/mw-push"];

	it("runs session start, turn and end, and no bare heartbeat", () => {
		const plan = claudePlan(argv);
		const by = (e: string) =>
			plan.filter((p) => p.event === e).map((p) => p.hook.command);
		expect(by("SessionStart")).toContain(
			helperCommand(argv, "session start --tool claude-code"),
		);
		expect(by("Stop")).toEqual([
			helperCommand(argv, "session turn --tool claude-code"),
		]);
		expect(by("SubagentStop")).toEqual([
			helperCommand(argv, "session turn --tool claude-code"),
		]);
		expect(by("SessionEnd")).toEqual([
			helperCommand(argv, "session end --tool claude-code"),
		]);
		expect(JSON.stringify(plan)).not.toContain("--heartbeat");
		for (const p of plan.filter(
			(p) => p.event !== "UserPromptSubmit" && p.event !== "PreToolUse",
		))
			expect(p.hook.timeout).toBeLessThanOrEqual(30);
		for (const p of plan.filter(
			(p) => p.event !== "UserPromptSubmit" && p.event !== "PreToolUse",
		))
			expect(p.hook.async).toBe(true);
	});

	it("counts hooks without today's time limit as outdated", () => {
		const settings = join(h.home, ".claude", "settings.json");
		mkdirSync(join(h.home, ".claude"), { recursive: true });
		const act = new Activity(h.home, () => Date.now());
		install(
			{ home: h.home, activity: act, now: Date.now, argv },
			"claude-code",
		);
		expect(hooksOutdated(h.home, "claude-code", argv)).toBe(false);
		// As written by the first release of these hooks: no timeout recorded.
		const m = JSON.parse(
			readFileSync(join(h.home, ".musterward", "hooks.json"), "utf8"),
		);
		for (const f of m.tools["claude-code"].files)
			for (const e of f.json ?? []) delete e.timeout;
		writeFileSync(join(h.home, ".musterward", "hooks.json"), JSON.stringify(m));
		expect(hooksOutdated(h.home, "claude-code", argv)).toBe(true);
		install(
			{ home: h.home, activity: act, now: Date.now, argv },
			"claude-code",
		);
		expect(hooksOutdated(h.home, "claude-code", argv)).toBe(false);
		expect(readFileSync(settings, "utf8")).toContain('"timeout": 15');
	});

	it("replaces the heartbeat hooks an earlier helper put in, keeping the person's own", () => {
		const settings = join(h.home, ".claude", "settings.json");
		mkdirSync(join(h.home, ".claude"), { recursive: true });
		const beat = helperCommand(argv, "send --heartbeat --tool claude-code");
		writeFileSync(
			settings,
			JSON.stringify({
				hooks: {
					Stop: [
						{ hooks: [{ type: "command", command: "say done" }] },
						{ hooks: [{ type: "command", command: beat, async: true }] },
					],
				},
			}),
		);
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
								json: [{ event: "Stop", command: beat }],
							},
						],
					},
				},
			}),
		);
		expect(hooksOutdated(h.home, "claude-code", argv)).toBe(true);
		const plan = planInstall(h.home, "claude-code", argv);
		expect(plan.some((c) => c.text.includes(`take out "${beat}"`))).toBe(true);
		expect(
			plan.some((c) => c.text.includes("session turn --tool claude-code")),
		).toBe(true);
		const act = new Activity(h.home, () => Date.now());
		install(
			{ home: h.home, activity: act, now: Date.now, argv },
			"claude-code",
		);
		const after = readFileSync(settings, "utf8");
		expect(after).not.toContain("--heartbeat");
		expect(after).toContain("say done");
		expect(after).toContain("session turn --tool claude-code");
		expect(hooksOutdated(h.home, "claude-code", argv)).toBe(false);
		expect(planInstall(h.home, "claude-code", argv)).toEqual([]);
		expect(readManifest(h.home).tools["claude-code"]).toBeDefined();
		expect(existsSync(join(h.home, ".musterward", "backups"))).toBe(true);
	});
});

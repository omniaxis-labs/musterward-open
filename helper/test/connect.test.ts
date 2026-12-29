import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity, redact } from "../src/activity.ts";
import { addNote, hasNote } from "../src/agent-note.ts";
import { readConfig } from "../src/config.ts";
import {
	claudePlan,
	codexNotifyLine,
	hooksState,
	install,
	remove,
} from "../src/hooks.ts";
import { main } from "../src/index.ts";
import { helperArgv } from "../src/launcher.ts";
import type { ProcessRunner } from "../src/proc.ts";
import { plist, plistPath } from "../src/service.ts";
import {
	allFiles,
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
	verifyRequest,
} from "./helpers.ts";

/**
 * The connect workflow on the computer: mw-push connect against a fake Musterward,
 * the computer's name, the hooks (reversible, idempotent), the background
 * helper's files, and the activity log, which never holds the private key
 * or a signature.
 */

let h: { home: string; cleanup: () => void };
let stub: Stub;
let projects: string;

beforeEach(async () => {
	h = tempHome();
	stub = await startStub();
	projects = join(h.home, "Code");
	mkdirSync(join(projects, "web-app", ".git"), { recursive: true });
	mkdirSync(join(projects, "notes"), { recursive: true });
	mkdirSync(join(h.home, ".claude"), { recursive: true });
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

/** Records every command and answers like the real programs would. */
function fakeRun(calls: string[]): ProcessRunner {
	return async (bin, args, opts) => {
		calls.push(`${bin} ${args.join(" ")}${opts.cwd ? ` @${opts.cwd}` : ""}`);
		if (bin === "hostname") return { code: 0, stdout: "build-box\n" };
		if (bin === "scutil") return { code: 0, stdout: "Rowan's MacBook Pro\n" };
		if (bin === "sw_vers") return { code: 0, stdout: "16.1\n" };
		if (bin === "git")
			return { code: 0, stdout: "git@github.com:Acme/Web-App.git\n" };
		if (bin === "launchctl") return { code: 0, stdout: "" };
		// The self-test after installing hooks starts the helper by its path.
		if (args.at(-1) === "version") return { code: 0, stdout: "0.1.0\n" };
		return { code: 127, stdout: "" };
	};
}

/** A fake Musterward: pending once, then approved; device reports verified. */
function fakeMusterward(
	opts: { approve?: boolean; deviceStatus?: number } = {},
) {
	let polls = 0;
	let publicKey = "";
	stub.respond((r: Recorded) => {
		if (r.path === "/v1/pair/submit") {
			if (r.json?.code !== "ABCD-2345")
				return { status: 404, body: '{"error":"invalid_code"}' };
			publicKey = String(r.json?.public_key);
			return { status: 202, body: '{"state":"pending"}' };
		}
		if (r.path === "/v1/pair/poll") {
			polls++;
			if (r.json?.public_key !== publicKey) return { status: 404 };
			return polls < 2 || opts.approve === false
				? { status: 200, body: '{"state":"pending"}' }
				: {
						status: 200,
						body: JSON.stringify({
							state: "approved",
							key_id: "mwk_paired",
							device_name: "Build box",
						}),
					};
		}
		if (r.path === "/v1/device") {
			const ok = verifyRequest({
				keyId: r.headers["musterward-key"] ?? "",
				timestamp: r.headers["musterward-timestamp"] ?? "",
				signature: (r.headers["musterward-signature"] ?? "").slice(4),
				eventId: r.headers["musterward-event-id"] ?? "",
				rawBody: new Uint8Array(Buffer.from(r.body)),
				publicKeyB64: publicKey,
				nowMs: Date.now(),
			});
			return ok.ok
				? { status: opts.deviceStatus ?? 200, body: "{}" }
				: { status: 401 };
		}
		return r.verified?.ok === false ? { status: 401 } : { status: 202 };
	});
	return { publicKey: () => publicKey };
}

const deps = (calls: string[], over: Partial<TestDeps> = {}) =>
	testDeps(h.home, undefined, {
		run: fakeRun(calls),
		cwd: () => h.home,
		uid: 501,
		...over,
	});

/** The private key's seed, from the file store. */
const seed = (label: string) =>
	readFileSync(join(h.home, ".musterward", "keys", label), "utf8").trim();

describe("mw-push connect", () => {
	it("sends the facts, waits for approval, saves the key id and origin, and reports", async () => {
		const calls: string[] = [];
		const fake = fakeMusterward();
		const d = deps(calls);
		const code = await main(
			[
				"connect",
				"abcd-2345",
				"--projects",
				projects,
				"--yes",
				"--ingest",
				stub.origin,
				"--store",
				"file",
			],
			d,
		);
		expect(code, d.stderr.join("\n")).toBe(0);
		// The computer's name (hostname off macOS) and the one repository.
		expect(calls).toContain("hostname ");
		expect(calls).toContain(
			`git remote get-url origin @${join(projects, "web-app")}`,
		);
		const submit = stub.requests.find((r) => r.path === "/v1/pair/submit");
		expect(submit?.json).toMatchObject({
			code: "ABCD-2345",
			computer_name: "build-box",
			tools: ["claude-code"],
			projects: [{ name: "web-app", repository: "github.com/acme/web-app" }],
		});
		expect(submit?.json?.public_key).toBe(fake.publicKey());
		const config = readConfig(h.home);
		expect(config).toMatchObject({
			key_id: "mwk_paired",
			label: "musterward",
			ingest_origin: stub.origin,
			device_name: "Build box",
		});
		// The report reached Musterward, signed by the new key.
		const report = stub.requests.find((r) => r.path === "/v1/device");
		expect(report?.json).toMatchObject({
			report: {
				hooks: {
					"claude-code": false,
					codex: false,
					"grok-build": false,
					antigravity: false,
				},
				service: false,
			},
		});
		expect(
			((report?.json?.activity ?? []) as unknown[]).length,
		).toBeGreaterThan(3);
		// Each step was printed as it happened.
		const out = d.stderr.join("\n");
		expect(out).toContain("Read this computer's name");
		expect(out).toContain("$ git remote get-url origin");
		expect(out).toContain('Connected as "Build box"');
		expect(out).toContain("The next steps are buttons in Musterward");
		expect(out).toContain("Check that Musterward shows the same words: ");
	});

	it("reads the name with scutil on macOS", async () => {
		const calls: string[] = [];
		fakeMusterward();
		const d = deps(calls, { platform: "darwin" });
		await main(
			[
				"connect",
				"ABCD-2345",
				"--projects",
				projects,
				"--yes",
				"--ingest",
				stub.origin,
				"--store",
				"file",
			],
			d,
		);
		expect(calls).toContain("scutil --get ComputerName");
		expect(calls).not.toContain("hostname ");
		expect(stub.requests[0]?.json?.computer_name).toBe("Rowan's MacBook Pro");
		expect(stub.requests[0]?.json?.os).toBe("macOS 16.1");
	});

	it("says plainly when the code is not valid", async () => {
		fakeMusterward();
		const d = deps([]);
		const code = await main(
			["connect", "ZZZZ-9999", "--ingest", stub.origin, "--store", "file"],
			d,
		);
		expect(code).toBe(2);
		expect(d.stderr.join("\n")).toContain("not valid or has expired");
		expect(readConfig(h.home).key_id).toBeUndefined();
	});

	it("never writes the private key or a signature anywhere it logs or sends", async () => {
		fakeMusterward();
		const d = deps([]);
		await main(
			[
				"connect",
				"ABCD-2345",
				"--projects",
				projects,
				"--yes",
				"--ingest",
				stub.origin,
				"--store",
				"file",
			],
			d,
		);
		// And a status update, which is signed.
		const send = await main(
			[
				"send",
				"--workstream",
				"w",
				"--heartbeat",
				"--repository",
				"git@github.com:acme/web-app.git",
			],
			d,
		);
		expect(send).toBe(0);
		const secret = seed("musterward");
		const signatures = stub.requests
			.map((r) => r.headers["musterward-signature"] ?? "")
			.filter(Boolean)
			.map((s) => s.slice(4));
		expect(signatures.length).toBeGreaterThan(1);
		const logged = allFiles(join(h.home, ".musterward"))
			.filter((f) => !f.includes(`${join(".musterward", "keys")}`))
			.map((f) => readFileSync(f, "utf8"))
			.join("\n");
		const sent = stub.requests.map((r) => r.body).join("\n");
		for (const text of [
			logged,
			sent,
			d.stderr.join("\n"),
			d.stdout.join("\n"),
		]) {
			expect(text).not.toContain(secret);
			for (const s of signatures) expect(text).not.toContain(s);
		}
		// The full pairing code is not kept either.
		expect(logged).not.toContain("ABCD-2345");
		// The update named its repository, normalised.
		const event = stub.requests.find((r) => r.path === "/v1/events");
		expect(event?.json?.repository).toBe("github.com/acme/web-app");
		// And it is in the log with its exact body, marked signed.
		expect(logged).toContain('"signature":"signed"');
	});

	it("a disconnected computer takes its own hooks out on the next report", async () => {
		fakeMusterward({ deviceStatus: 410 });
		const d = deps([]);
		await main(
			[
				"connect",
				"ABCD-2345",
				"--projects",
				projects,
				"--yes",
				"--ingest",
				stub.origin,
				"--store",
				"file",
			],
			d,
		);
		install(
			{ home: h.home, activity: new Activity(h.home, Date.now), now: Date.now },
			"claude-code",
		);
		addNote(
			{ home: h.home, activity: new Activity(h.home, Date.now), now: Date.now },
			"claude-code",
		);
		expect(hooksState(h.home)["claude-code"]).toBe(true);
		await main(["sync"], d);
		expect(hooksState(h.home)["claude-code"]).toBe(false);
		// The agent note goes with the hooks: its command needs the key.
		expect(hasNote(h.home, "claude-code")).toBe(false);
		expect(d.stderr.join("\n")).toContain("was disconnected");
	});
});

describe("mw-push hooks", () => {
	const settings = () => join(h.home, ".claude", "settings.json");
	const original = {
		theme: "dark",
		hooks: {
			Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
		},
	};

	it("lists the changes, needs a yes, and adds exactly the hooks it listed", async () => {
		writeFileSync(settings(), JSON.stringify(original));
		const refused = deps([]);
		expect(
			await main(["hooks", "install", "--tool", "claude-code"], refused),
		).toBe(1);
		expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual(original);
		expect(refused.stderr.join("\n")).toMatch(/check" on PreToolUse/);

		const d = deps([], { confirm: async () => true });
		expect(await main(["hooks", "install", "--tool", "claude-code"], d)).toBe(
			0,
		);
		const after = JSON.parse(readFileSync(settings(), "utf8"));
		expect(after.theme).toBe("dark");
		expect(after.hooks.Stop).toHaveLength(2);
		expect(after.hooks.PreToolUse[0]).toEqual({
			matcher: "*",
			hooks: [claudePlan(helperArgv(h.home))[1]?.hook],
		});
		// A copy was kept first.
		expect(readdirSync(join(h.home, ".musterward", "backups")).length).toBe(1);
	});

	it("install twice changes nothing; remove puts the file back exactly", async () => {
		writeFileSync(settings(), JSON.stringify(original));
		const d = deps([]);
		await main(["hooks", "install", "--tool", "claude-code", "--yes"], d);
		const once = readFileSync(settings(), "utf8");
		await main(["hooks", "install", "--tool", "claude-code", "--yes"], d);
		expect(readFileSync(settings(), "utf8")).toBe(once);
		expect(d.stderr.join("\n")).toContain("already on");
		await main(["hooks", "remove", "--yes"], d);
		expect(JSON.parse(readFileSync(settings(), "utf8"))).toEqual(original);
		await main(["hooks", "remove", "--yes"], d);
		expect(d.stderr.join("\n")).toContain("nothing to take out");
	});

	it("for Codex, puts notify before any table and takes out only its own lines", async () => {
		mkdirSync(join(h.home, ".codex"), { recursive: true });
		const toml = join(h.home, ".codex", "config.toml");
		const before = 'model = "o5"\n\n[profiles.work]\nmodel = "o5-mini"\n';
		writeFileSync(toml, before);
		const a = new Activity(h.home, Date.now);
		install({ home: h.home, activity: a, now: Date.now }, "codex");
		const text = readFileSync(toml, "utf8");
		expect(text.indexOf(codexNotifyLine(helperArgv(h.home)))).toBeLessThan(
			text.indexOf("[profiles.work]"),
		);
		expect(existsSync(join(h.home, ".codex", "hooks.json"))).toBe(true);
		remove({ home: h.home, activity: a, now: Date.now }, "codex");
		expect(readFileSync(toml, "utf8")).toBe(before);
		// hooks.json did not exist before, so it is gone again.
		expect(existsSync(join(h.home, ".codex", "hooks.json"))).toBe(false);
	});

	it("leaves a notify program that is not Musterward's alone", () => {
		mkdirSync(join(h.home, ".codex"), { recursive: true });
		const toml = join(h.home, ".codex", "config.toml");
		writeFileSync(toml, 'notify = ["my-notifier"]\n');
		install(
			{ home: h.home, activity: new Activity(h.home, Date.now), now: Date.now },
			"codex",
		);
		expect(readFileSync(toml, "utf8")).toBe('notify = ["my-notifier"]\n');
	});
});

describe("mw-push service", () => {
	it("writes a LaunchAgent that runs the sync loop, and removes it", async () => {
		const calls: string[] = [];
		const d = deps(calls, { platform: "darwin" });
		expect(await main(["service", "install", "--yes"], d)).toBe(0);
		const path = plistPath(h.home);
		const text = readFileSync(path, "utf8");
		expect(text).toContain("<string>com.musterward.helper</string>");
		expect(text).toContain("<string>sync</string>");
		expect(text).toContain("<string>--watch</string>");
		expect(text).toContain("<key>KeepAlive</key>");
		expect(calls).toContain(`launchctl bootstrap gui/501 ${path}`);
		expect(await main(["service", "remove"], d)).toBe(0);
		expect(existsSync(path)).toBe(false);
		expect(calls).toContain("launchctl bootout gui/501/com.musterward.helper");
	});

	it("explains it is macOS only elsewhere, and writes nothing", async () => {
		const d = deps([]);
		expect(await main(["service", "install"], d)).toBe(1);
		expect(d.stderr.join("\n")).toContain("macOS");
		expect(existsSync(plistPath(h.home))).toBe(false);
	});

	it("escapes the paths it writes", () => {
		const t = plist({ argv: ["/n", "/a&b<c"], home: "/h", board: '/x"y' });
		expect(t).toContain("/a&amp;b&lt;c");
		expect(t).toContain("/x&quot;y");
	});
});

describe("the activity log", () => {
	it("replaces anything named like a secret before it is kept", () => {
		expect(
			redact({
				signature: "abc",
				headers: { "Musterward-Signature": "v1a=xyz" },
				private_key: "k",
				nested: [{ token: "t", ok: 1 }],
			}),
		).toEqual({
			signature: "signed",
			headers: { "Musterward-Signature": "signed" },
			private_key: "[not shown]",
			nested: [{ token: "[not shown]", ok: 1 }],
		});
	});

	it("mw-push activity shows what happened, oldest first", async () => {
		const a = new Activity(h.home, () => Date.parse("2026-11-03T00:00:00Z"));
		a.record("command", "Read this computer's name", { command: "hostname" });
		a.record("file", "Added hooks", {
			file: "~/.claude/settings.json",
			change: "added",
		});
		const d = deps([]);
		expect(await main(["activity"], d)).toBe(0);
		expect(d.stdout[0]).toContain("Read this computer's name");
		expect(d.stdout[1]).toContain("$ hostname");
		expect(d.stdout.join("\n")).toContain("~/.claude/settings.json: added");
	});
});

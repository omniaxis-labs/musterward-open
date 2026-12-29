import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { readConfig, writeConfig } from "../src/config.ts";
import { privateDir } from "../src/files.ts";
import { hooksState } from "../src/hooks.ts";
import { main } from "../src/index.ts";
import { verifyPhrase } from "../src/intake/phrase.ts";
import { initKey } from "../src/keys.ts";
import { launcherPath } from "../src/launcher.ts";
import type { ProcessRunner } from "../src/proc.ts";
import { approvedKinds } from "../src/requests.ts";
import { plist } from "../src/service.ts";
import {
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
	verifyRequest,
} from "./helpers.ts";

/**
 * Connecting, on the computer: nothing looked in or sent without a yes, the
 * check phrase and a code another computer tried, hooks by absolute path
 * with a self-test, the key renewed in its last 14 days, the portal's steps
 * asked about here, and secrets never logged.
 */

let h: { home: string; cleanup: () => void };
let stub: Stub;
let projects: string;

beforeEach(async () => {
	h = tempHome();
	stub = await startStub();
	projects = join(h.home, "Code");
	mkdirSync(join(projects, "web-app", ".git"), { recursive: true });
	mkdirSync(join(h.home, ".claude"), { recursive: true });
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

function fakeRun(calls: string[], selfTestOk = true): ProcessRunner {
	return async (bin, args, opts) => {
		calls.push(`${bin} ${args.join(" ")}${opts.cwd ? ` @${opts.cwd}` : ""}`);
		if (args.at(-1) === "version")
			return selfTestOk
				? { code: 0, stdout: "0.1.0\n" }
				: { code: 127, stdout: "" };
		if (bin === "hostname") return { code: 0, stdout: "build-box\n" };
		if (bin === "git")
			return { code: 0, stdout: "git@github.com:Acme/Web-App.git\n" };
		return { code: 0, stdout: "" };
	};
}

const deps = (calls: string[], over: Partial<TestDeps> = {}) =>
	testDeps(h.home, undefined, {
		run: fakeRun(calls),
		cwd: () => projects,
		uid: 501,
		...over,
	});

/** A fake Musterward that approves on the first poll (or says conflict). */
function approving(poll: "approved" | "conflict" = "approved") {
	stub.respond((r: Recorded) => {
		if (r.path === "/v1/pair/submit")
			return { status: 202, body: '{"state":"pending"}' };
		if (r.path === "/v1/pair/poll")
			return {
				status: 200,
				body: JSON.stringify(
					poll === "approved"
						? { state: "approved", key_id: "mwk_new", device_name: "Box" }
						: { state: "conflict" },
				),
			};
		return { status: 200, body: '{"ok":true,"requests":[]}' };
	});
}

const connect = (d: TestDeps, ...extra: string[]) =>
	main(
		[
			"connect",
			"ABCD-2345",
			"--ingest",
			stub.origin,
			"--store",
			"file",
			...extra,
		],
		d,
	);

const submitted = () => stub.requests.find((r) => r.path === "/v1/pair/submit");

describe("nothing is looked in or sent without a yes", () => {
	it("with no terminal: no folder looked in, no project sent", async () => {
		approving();
		const calls: string[] = [];
		expect(await connect(deps(calls))).toBe(0);
		expect(calls.some((c) => c.startsWith("git "))).toBe(false);
		expect(submitted()?.json?.projects).toEqual([]);
	});

	it("a yes to looking but a no to sending sends none", async () => {
		approving();
		const calls: string[] = [];
		const answers = [true, false];
		const d = deps(calls, { confirm: async () => answers.shift() ?? false });
		expect(await connect(d)).toBe(0);
		expect(calls.some((c) => c.startsWith("git remote"))).toBe(true);
		expect(d.stderr.join("\n")).toContain("web-app  (github.com/acme/web-app)");
		expect(submitted()?.json?.projects).toEqual([]);
	});

	it("two yeses send exactly the listed projects", async () => {
		approving();
		const d = deps([], { confirm: async () => true });
		expect(await connect(d)).toBe(0);
		expect(submitted()?.json?.projects).toEqual([
			{ name: "web-app", repository: "github.com/acme/web-app" },
		]);
		// Where the person let it look is where it looks for the work file
		// later.
		expect(readConfig(h.home).project_roots).toEqual([projects]);
	});

	it("remembers no folder it was not allowed to look in", async () => {
		approving();
		const d = deps([], { confirm: async () => false });
		expect(await connect(d)).toBe(0);
		expect(readConfig(h.home).project_roots).toBeUndefined();
	});
});

describe("the check phrase and a contested code", () => {
	it("shows the phrase made from the key it sent", async () => {
		approving();
		const d = deps([]);
		await connect(d);
		const key = String(submitted()?.json?.public_key);
		expect(d.stderr.join("\n")).toContain(
			`Check that Musterward shows the same words: ${verifyPhrase(key)}`,
		);
	});

	it("stops, and removes its new key, when another computer tried the code", async () => {
		approving("conflict");
		const d = deps([]);
		expect(await connect(d)).toBe(2);
		expect(d.stderr.join("\n")).toContain(
			"Another computer also tried this code",
		);
		expect(existsSync(join(h.home, ".musterward", "keys", "musterward"))).toBe(
			false,
		);
		expect(readConfig(h.home).key_id).toBeUndefined();
	});
});

describe("hooks by absolute path, checked", () => {
	it("name the launcher by its full path and say when the self-test works", async () => {
		mkdirSync(join(h.home, ".local", "bin"), { recursive: true });
		const launcher = launcherPath(h.home);
		writeFileSync(
			launcher,
			'#!/bin/sh\nexec node "$HOME/.musterward/helper/bin/mw-push" "$@"\n',
		);
		chmodSync(launcher, 0o755);
		const d = deps([]);
		expect(
			await main(["hooks", "install", "--tool", "claude-code", "--yes"], d),
		).toBe(0);
		const settings = readFileSync(
			join(h.home, ".claude", "settings.json"),
			"utf8",
		);
		expect(settings).toContain(`"command": "${launcher} check"`);
		expect(settings).not.toMatch(/"command": "mw-push /);
		expect(d.stderr.join("\n")).toContain("Live updates are on.");
	});

	it("say plainly when coding tools could not start the helper", async () => {
		const d = deps([], { run: fakeRun([], false) });
		expect(
			await main(["hooks", "install", "--tool", "claude-code", "--yes"], d),
		).toBe(1);
		expect(d.stderr.join("\n")).toContain("did not start");
	});
});

/** Connected already: a key on file, the config saved. */
async function connected(d: TestDeps): Promise<string> {
	const r = await initKey(d, "musterward", "file");
	if (!r.ok) throw new Error("no key");
	writeConfig(h.home, {
		key_id: "mwk_old",
		label: "musterward",
		ingest_origin: stub.origin,
	});
	return r.publicKeyB64;
}

describe("the key renews itself in its last 14 days", () => {
	it("asks with the current key, then uses the new one and removes the old", async () => {
		const d = deps([]);
		const oldKey = await connected(d);
		let renewKey = "";
		stub.respond((r: Recorded) => {
			const ok = verifyRequest({
				keyId: r.headers["musterward-key"] ?? "",
				timestamp: r.headers["musterward-timestamp"] ?? "",
				signature: (r.headers["musterward-signature"] ?? "").slice(4),
				eventId: r.headers["musterward-event-id"] ?? "",
				rawBody: new Uint8Array(Buffer.from(r.body)),
				publicKeyB64: oldKey,
				nowMs: Date.now(),
			});
			if (!ok.ok) return { status: 401 };
			const renew = (r.json?.renew as { public_key?: string } | undefined)
				?.public_key;
			if (renew) renewKey = renew;
			return {
				status: 200,
				body: JSON.stringify({
					ok: true,
					requests: [],
					key_expires_at: new Date(Date.now() + 5 * 86_400_000).toISOString(),
					...(renew
						? {
								renewal: {
									outcome: "renewed",
									key_id: "mwk_renewed",
									expires_at: new Date(
										Date.now() + 90 * 86_400_000,
									).toISOString(),
								},
							}
						: {}),
				}),
			};
		});
		expect(await main(["sync"], d)).toBe(0);
		expect(renewKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const config = readConfig(h.home);
		expect(config.key_id).toBe("mwk_renewed");
		expect(config.label).not.toBe("musterward");
		expect(existsSync(join(h.home, ".musterward", "keys", "musterward"))).toBe(
			false,
		);
		expect(d.stderr.join("\n")).toContain("Renewed this computer's key");
	});
});

describe("the portal's steps are asked about here", () => {
	function requesting(kind: string) {
		const seen: Recorded[] = [];
		stub.respond((r: Recorded) => {
			seen.push(r);
			const updates = (r.json?.request_updates as unknown[]) ?? [];
			return {
				status: 200,
				body: JSON.stringify({
					ok: true,
					requests:
						updates.length > 0
							? []
							: [
									{
										id: "11111111-1111-4111-8111-111111111111",
										kind,
										params: {},
									},
								],
				}),
			};
		});
		return seen;
	}

	it("shows what it will do, does it after a yes, and tells Musterward", async () => {
		const d = deps([], { confirm: async () => true });
		await connected(d);
		const seen = requesting("hooks_install");
		expect(await main(["sync"], d)).toBe(0);
		const out = d.stderr.join("\n");
		expect(out).toContain("Musterward asks: Turn on live updates");
		expect(out).toMatch(/settings\.json: add .*check" on PreToolUse/);
		expect(hooksState(h.home)["claude-code"]).toBe(true);
		const update = seen.find((r) => r.json?.request_updates);
		expect(update?.json?.request_updates).toEqual([
			expect.objectContaining({
				id: "11111111-1111-4111-8111-111111111111",
				state: "done",
			}),
		]);
		expect([...approvedKinds(h.home)]).toEqual(["hooks_install"]);
	});

	it("a no is reported as declined, and nothing changes", async () => {
		const d = deps([], { confirm: async () => false });
		await connected(d);
		const seen = requesting("hooks_install");
		await main(["sync"], d);
		expect(hooksState(h.home)["claude-code"]).toBe(false);
		expect(
			seen.find((r) => r.json?.request_updates)?.json?.request_updates,
		).toEqual([expect.objectContaining({ state: "declined" })]);
	});

	it("with nobody to ask (no terminal, not macOS) it waits and says so", async () => {
		const d = deps([]);
		await connected(d);
		const seen = requesting("hooks_install");
		await main(["sync"], d);
		expect(
			seen.find((r) => r.json?.request_updates)?.json?.request_updates,
		).toEqual([
			expect.objectContaining({
				state: "asked",
				message: expect.stringContaining("Waiting for someone"),
			}),
		]);
		expect(hooksState(h.home)["claude-code"]).toBe(false);
	});
});

describe("the background helper and disconnecting", () => {
	it("runs the helper by its launcher, restarted only after an error", () => {
		const t = plist({
			argv: ["/opt/x/.local/bin/mw-push"],
			home: "/opt/x",
		});
		expect(t).toContain("<string>/opt/x/.local/bin/mw-push</string>");
		expect(t).toMatch(
			/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/,
		);
	});

	it("sync with no connection stops cleanly (exit 0)", async () => {
		const d = deps([]);
		expect(await main(["sync"], d)).toBe(0);
		expect(d.stderr.join("\n")).toContain("not connected");
	});

	it("a disconnected computer removes its key and forgets it", async () => {
		const d = deps([]);
		await connected(d);
		const briefs = privateDir(h.home, "briefs");
		stub.respond(() => ({ status: 410, body: '{"disconnected":true}' }));
		await main(["sync"], d);
		expect(existsSync(briefs), "the briefs kept here").toBe(false);
		expect(existsSync(join(h.home, ".musterward", "keys", "musterward"))).toBe(
			false,
		);
		expect(readConfig(h.home).key_id).toBeUndefined();
	});
});

describe("secrets never reach the log", () => {
	it("a command line with a password in its address is logged without it", () => {
		const a = new Activity(h.home, Date.now);
		a.record("command", "Read a remote", {
			command: `git fetch https://${"alice:hunter2pass"}@github.com/acme/x.git`,
			note: `token ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`,
		});
		const log = readFileSync(a.logPath, "utf8");
		expect(log).not.toContain("hunter2pass");
		expect(log).not.toContain("a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
		expect(log).toContain("github.com/acme/x.git");
	});
});

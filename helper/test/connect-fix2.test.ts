import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { readConfig, writeConfig } from "../src/config.ts";
import { hooksState } from "../src/hooks.ts";
import { main } from "../src/index.ts";
import { initKey, keysDir } from "../src/keys.ts";
import type { ProcessRunner } from "../src/proc.ts";
import { approvedKinds, askHere } from "../src/requests.ts";
import {
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * Staying connected, on the computer: a renewal whose answer was lost is
 * sent again with the same key; a key renewed by something else is an
 * error, not "try later"; a yes is remembered per kind and
 * per connection, and forgotten when the person undoes the step or the
 * computer is disconnected; the portal can never name a file; and the
 * macOS question defaults to "Not now".
 */

let h: { home: string; cleanup: () => void };
let stub: Stub;

beforeEach(async () => {
	h = tempHome();
	stub = await startStub();
	mkdirSync(join(h.home, ".claude"), { recursive: true });
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

const fakeRun: ProcessRunner = async (_bin, args) =>
	args.at(-1) === "version"
		? { code: 0, stdout: "0.1.0\n" }
		: { code: 0, stdout: "" };

const deps = (over: Partial<TestDeps> = {}) =>
	testDeps(h.home, undefined, {
		run: fakeRun,
		cwd: () => h.home,
		uid: 501,
		...over,
	});

async function connected(d: TestDeps): Promise<void> {
	const r = await initKey(d, "musterward", "file");
	if (!r.ok) throw new Error("no key");
	writeConfig(h.home, {
		key_id: "mwk_old",
		label: "musterward",
		ingest_origin: stub.origin,
	});
}

const DAY = 86_400_000;

/** A Musterward whose answer to a renewal is chosen by the test. */
function renewing(answer: (n: number, key: string) => object | "lost") {
	const keys: string[] = [];
	stub.respond((r: Recorded) => {
		const key = (r.json?.renew as { public_key?: string } | undefined)
			?.public_key;
		const base = {
			ok: true,
			requests: [],
			key_expires_at: new Date(Date.now() + 5 * DAY).toISOString(),
		};
		if (!key) return { status: 200, body: JSON.stringify(base) };
		keys.push(key);
		const a = answer(keys.length, key);
		if (a === "lost") return { status: 502, body: "" };
		return { status: 200, body: JSON.stringify({ ...base, renewal: a }) };
	});
	return keys;
}

const renewed = {
	outcome: "renewed",
	key_id: "mwk_renewed",
	expires_at: new Date(Date.now() + 90 * DAY).toISOString(),
};

describe("a lost renewal answer", () => {
	it("keeps the pending key and sends the same public key until it is settled", async () => {
		const d = deps();
		await connected(d);
		const keys = renewing((n) => (n === 1 ? "lost" : renewed));
		await main(["sync"], d);
		const pending = readConfig(h.home);
		expect(pending.key_id).toBe("mwk_old");
		expect(pending.pending_label).toMatch(/\S/);
		expect(pending.pending_public_key).toBe(keys[0]);
		expect(
			existsSync(join(keysDir(h.home), pending.pending_label as string)),
		).toBe(true);
		await main(["sync"], d);
		expect(keys).toHaveLength(2);
		expect(keys[1]).toBe(keys[0]);
		const after = readConfig(h.home);
		expect(after.key_id).toBe("mwk_renewed");
		expect(after.label).toBe(pending.pending_label);
		expect(after.pending_label).toBeUndefined();
		expect(after.pending_public_key).toBeUndefined();
		expect(existsSync(join(keysDir(h.home), "musterward"))).toBe(false);
	});

	it("drops the pending key when Musterward says it is not time yet", async () => {
		const d = deps();
		await connected(d);
		renewing(() => ({ outcome: "not_yet" }));
		await main(["sync"], d);
		const c = readConfig(h.home);
		expect(c.pending_label).toBeUndefined();
		expect(c.key_id).toBe("mwk_old");
		expect(existsSync(join(keysDir(h.home), "musterward"))).toBe(true);
	});
});

describe("a key renewed by something else", () => {
	for (const outcome of ["already_renewed", "copied"])
		it(`says so plainly when Musterward answers ${outcome}`, async () => {
			const d = deps();
			await connected(d);
			renewing(() => ({ outcome }));
			await main(["sync"], d);
			const out = d.stderr.join("\n");
			expect(out).toContain(
				"This computer's key was renewed by something else",
			);
			expect(out).toContain("connect it again");
			expect(out).not.toMatch(/try again later|did not renew yet/);
			expect(readConfig(h.home).pending_label).toBeUndefined();
		});
});

describe("a yes is remembered narrowly", () => {
	function requesting(kind: string, params: object = {}) {
		const seen: Recorded[] = [];
		let n = 0;
		stub.respond((r: Recorded) => {
			seen.push(r);
			n += 1;
			return {
				status: 200,
				body: JSON.stringify({
					ok: true,
					requests:
						r.json?.request_updates || n > 1
							? []
							: [
									{
										id: `1111111${n}-1111-4111-8111-111111111111`,
										kind,
										params,
									},
								],
				}),
			};
		});
		return seen;
	}

	it("removing the hooks forgets the yes for them; a remembered run is still announced", async () => {
		const d = deps({ confirm: async () => true });
		await connected(d);
		requesting("hooks_install");
		await main(["sync"], d);
		expect([...approvedKinds(h.home)]).toEqual(["hooks_install"]);
		// Remembered: the next request runs without asking, but says so.
		const quiet = deps({ confirm: async () => false });
		await main(["hooks", "remove", "--yes"], quiet);
		expect(hooksState(h.home)["claude-code"]).toBe(false);
		expect([...approvedKinds(h.home)]).toEqual([]);
		requesting("hooks_install");
		await main(["sync"], quiet);
		// Asked again, and the no stands.
		expect(quiet.stderr.join("\n")).toContain(
			"Musterward asks: Turn on live updates",
		);
		expect(hooksState(h.home)["claude-code"]).toBe(false);
	});

	it("announces a remembered run here, not only in the log", async () => {
		const d = deps({ confirm: async () => true });
		await connected(d);
		requesting("hooks_install");
		await main(["sync"], d);
		// Off again by hand (not through the helper), then asked again.
		writeFileSync(join(h.home, ".claude", "settings.json"), "{}\n");
		const later = deps();
		requesting("hooks_install");
		await main(["sync"], later);
		expect(later.stderr.join("\n")).toContain(
			"Musterward is doing what you allowed before: Turn on live updates",
		);
	});

	it("a new connection or a disconnection forgets every yes", async () => {
		const d = deps({ confirm: async () => true });
		await connected(d);
		requesting("hooks_install");
		await main(["sync"], d);
		expect([...approvedKinds(h.home)]).toEqual(["hooks_install"]);
		stub.respond(() => ({ status: 410, body: '{"disconnected":true}' }));
		await main(["sync"], d);
		expect([...approvedKinds(h.home)]).toEqual([]);
	});

	it("never brings in a file the portal names", async () => {
		const d = deps({ confirm: async () => true });
		await connected(d);
		const elsewhere = join(h.home, "elsewhere.json");
		writeFileSync(elsewhere, '{"items":[]}');
		const seen = requesting("history_import", { file: elsewhere });
		await main(["sync"], d);
		const out = d.stderr.join("\n");
		expect(out).not.toContain("elsewhere.json");
		expect(
			seen.find((r) => r.json?.request_updates)?.json?.request_updates,
		).toEqual([
			expect.objectContaining({
				state: "failed",
				message: expect.stringContaining("chosen on this computer"),
			}),
		]);
	});
});

describe("the macOS question", () => {
	it("defaults to Not now, and survives a long, quoted plan", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (_bin, args) => {
			calls.push(args);
			return { code: 0, stdout: "button returned:Not now\n" };
		};
		const a = await askHere(
			{
				home: h.home,
				platform: "darwin",
				activity: new Activity(h.home, Date.now),
				err: () => {},
				run,
			},
			"Turn on live updates",
			[`${"\\".repeat(5)}"${"x".repeat(1200)}`],
		);
		expect(a).toBe("no");
		const script = calls[0]?.[1] ?? "";
		expect(script).toContain('default button "Not now"');
		// No lone backslash before the closing quote.
		expect(script).toMatch(/[^\\]" with title "Musterward"/);
	});
});

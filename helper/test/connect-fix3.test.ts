import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readConfig, writeConfig } from "../src/config.ts";
import { main } from "../src/index.ts";
import { initKey, keysDir } from "../src/keys.ts";
import type { ProcessRunner } from "../src/proc.ts";
import { acquireLock } from "../src/spool.ts";
import {
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * Renewing the key, on the computer: one renewal at a time across
 * processes, and a pending key replaced only when it is truly gone;
 * switching to the new key in one write, and putting things right
 * after a crash; an admin's new key told apart from a copied one.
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

const DAY = 86_400_000;
const key = (label: string) => join(keysDir(h.home), label);

async function connected(d: TestDeps): Promise<void> {
	const r = await initKey(d, "musterward", "file");
	if (!r.ok) throw new Error("no key");
	writeConfig(h.home, {
		key_id: "mwk_old",
		label: "musterward",
		ingest_origin: stub.origin,
	});
}

/** Musterward: renews the first public key it sees; any other is a copy. */
function musterward() {
	const keys: string[] = [];
	stub.respond((r: Recorded) => {
		const k = (r.json?.renew as { public_key?: string } | undefined)
			?.public_key;
		const base = {
			ok: true,
			requests: [],
			key_expires_at: new Date(Date.now() + 5 * DAY).toISOString(),
		};
		if (!k) return { status: 200, body: JSON.stringify(base) };
		keys.push(k);
		const renewal =
			k === keys[0]
				? {
						outcome: "renewed",
						key_id: "mwk_renewed",
						expires_at: new Date(Date.now() + 90 * DAY).toISOString(),
					}
				: { outcome: "copied" };
		return { status: 200, body: JSON.stringify({ ...base, renewal }) };
	});
	return keys;
}

describe("one renewal at a time", () => {
	it("two helper processes renewing at once make one new key, never a copy", async () => {
		const a = deps();
		await connected(a);
		const keys = musterward();
		const b = deps({ pid: a.pid + 1 });
		await Promise.all([main(["sync"], a), main(["sync"], b)]);
		expect(new Set(keys).size).toBe(1);
		const out = [...a.stderr, ...b.stderr].join("\n");
		expect(out).not.toContain("renewed by something else");
		expect(readConfig(h.home).key_id).toBe("mwk_renewed");
	});

	it("waits while another process holds the renewal lock", async () => {
		const d = deps();
		await connected(d);
		const keys = musterward();
		const held = acquireLock(
			{ home: h.home, now: Date.now, pid: process.pid },
			{ dir: [], name: "renew.lock" },
		);
		expect(held).not.toBeNull();
		try {
			await main(["sync"], d);
			expect(keys).toEqual([]);
		} finally {
			held?.release();
		}
	});

	it("keeps a pending key it cannot read for now, rather than making another", async () => {
		const d = deps();
		await connected(d);
		const pending = await initKey(d, "musterward-2", "file");
		if (!pending.ok) throw new Error("no key");
		writeConfig(h.home, {
			pending_label: "musterward-2",
			pending_public_key: pending.publicKeyB64,
		});
		// Readable by others, so loadKey refuses it: not "missing".
		chmodSync(key("musterward-2"), 0o644);
		const keys = musterward();
		await main(["sync"], d);
		expect(keys).toEqual([]);
		expect(readConfig(h.home).pending_label).toBe("musterward-2");
		expect(existsSync(key("musterward-3"))).toBe(false);
	});
});

describe("switching keys survives a crash", () => {
	it("a finished renewal leaves no pending or retired key behind", async () => {
		const d = deps();
		await connected(d);
		musterward();
		await main(["sync"], d);
		const c = readConfig(h.home);
		expect(c.key_id).toBe("mwk_renewed");
		expect(c.pending_label).toBeUndefined();
		expect(c.retired_label).toBeUndefined();
		expect(existsSync(key("musterward"))).toBe(false);
		expect(existsSync(key(c.label as string))).toBe(true);
	});

	it("removes the old key a crash left behind, and keeps the live one", async () => {
		const d = deps();
		await connected(d);
		const next = await initKey(d, "musterward-2", "file");
		if (!next.ok) throw new Error("no key");
		// As a crash after the one config write leaves it.
		writeConfig(h.home, {
			key_id: "mwk_renewed",
			label: "musterward-2",
			retired_label: "musterward",
		});
		stub.respond(() => ({
			status: 200,
			body: JSON.stringify({ ok: true, requests: [] }),
		}));
		await main(["sync"], d);
		expect(existsSync(key("musterward"))).toBe(false);
		expect(existsSync(key("musterward-2"))).toBe(true);
		expect(readConfig(h.home).retired_label).toBeUndefined();
	});

	it("never treats the live key as pending or retired", async () => {
		const d = deps();
		await connected(d);
		writeConfig(h.home, {
			pending_label: "musterward",
			retired_label: "musterward",
		});
		stub.respond(() => ({
			status: 200,
			body: JSON.stringify({ ok: true, requests: [] }),
		}));
		await main(["sync"], d);
		const c = readConfig(h.home);
		expect(c.pending_label).toBeUndefined();
		expect(c.retired_label).toBeUndefined();
		expect(existsSync(key("musterward"))).toBe(true);
	});
});

describe("an admin's new key", () => {
	it("says the admin issued a new key, not that it was copied", async () => {
		const d = deps();
		await connected(d);
		stub.respond((r: Recorded) => ({
			status: 200,
			body: JSON.stringify({
				ok: true,
				requests: [],
				key_expires_at: new Date(Date.now() + 5 * DAY).toISOString(),
				...(r.json?.renew ? { renewal: { outcome: "rotated" } } : {}),
			}),
		}));
		await main(["sync"], d);
		const out = d.stderr.join("\n");
		expect(out).toContain("Your admin issued a new key");
		expect(out).not.toContain("copied");
		expect(readConfig(h.home).pending_label).toBeUndefined();
	});
});

import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readConfig, writeConfig } from "../src/config.ts";
import { initKey } from "../src/keys.ts";
import { tempHome, testDeps } from "./helpers.ts";

/**
 * One renewal at a time, across real processes: two helpers, started together as two
 * separate Node processes on one computer (one HOME, one config, keys in
 * key files), both find the key due for renewal at the same moment. A fake
 * Musterward holds both reports until both have arrived, so the two
 * renewals start together, and records every successor public key sent.
 * It answers the first key "renewed" and any other "copied". With the
 * renewal lock, exactly one successor key is ever sent.
 * (Taking the lock out of renewIfDue makes this test fail: both processes
 * send a key, and the second is answered "copied".)
 */

const BIN = join(import.meta.dirname, "..", "bin", "mw-push");
const DAY = 86_400_000;

let h: { home: string; cleanup: () => void };
let server: Server;
let origin = "";
let successors: string[] = [];

function fakeMusterward(): Promise<void> {
	successors = [];
	const held: Array<() => void> = [];
	let reports = 0;
	server = createServer((req, res) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c.toString();
		});
		req.on("end", () => {
			let json: Record<string, unknown> = {};
			try {
				json = JSON.parse(body) as Record<string, unknown>;
			} catch {
				// Not JSON: answered the same way.
			}
			const base = {
				ok: true,
				requests: [],
				key_expires_at: new Date(Date.now() + 5 * DAY).toISOString(),
			};
			const send = (o: object) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(o));
			};
			const renew = (json.renew as { public_key?: string } | undefined)
				?.public_key;
			if (renew) {
				successors.push(renew);
				send({
					...base,
					renewal:
						renew === successors[0]
							? {
									outcome: "renewed",
									key_id: "mwk_renewed",
									expires_at: new Date(Date.now() + 90 * DAY).toISOString(),
								}
							: { outcome: "copied" },
				});
				return;
			}
			if (req.url !== "/v1/device") {
				send({ ok: true });
				return;
			}
			// Hold the first two reports until both are here, then answer both
			// at once: the two renewals start together.
			reports += 1;
			held.push(() => send(base));
			if (reports === 2) for (const go of held.splice(0)) go();
			else if (reports > 2) for (const go of held.splice(0)) go();
			else
				setTimeout(() => {
					for (const go of held.splice(0)) go();
				}, 5_000);
		});
	});
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => {
			origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			resolve();
		}),
	);
}

beforeEach(async () => {
	h = tempHome();
	await fakeMusterward();
});
afterEach(async () => {
	await new Promise<void>((r) => server.close(() => r()));
	h.cleanup();
});

function helper(): Promise<{ code: number; err: string }> {
	return new Promise((resolve) => {
		execFile(
			process.execPath,
			[BIN, "sync"],
			{
				env: {
					HOME: h.home,
					PATH: process.env.PATH ?? "",
					// Keys in key files, as on any computer without a Keychain.
					MW_KEY_STORE: "file",
				},
				timeout: 30_000,
			},
			(err, _out, stderr) =>
				resolve({
					code: err ? Number((err as { code?: number }).code ?? 1) : 0,
					err: String(stderr),
				}),
		);
	});
}

describe("two helper processes renewing at once", () => {
	it("send exactly one successor key, and nothing is judged copied", async () => {
		const d = testDeps(h.home, undefined);
		const k = await initKey(d, "musterward", "file");
		if (!k.ok) throw new Error("no key");
		writeConfig(h.home, {
			key_id: "mwk_old",
			label: "musterward",
			ingest_origin: origin,
		});
		const [a, b] = await Promise.all([helper(), helper()]);
		expect([a.code, b.code]).toEqual([0, 0]);
		expect(successors).toHaveLength(1);
		const out = `${a.err}\n${b.err}`;
		expect(out).not.toContain("renewed by something else");
		const c = readConfig(h.home);
		expect(c.key_id).toBe("mwk_renewed");
		expect(c.pending_label).toBeUndefined();
	}, 60_000);
});

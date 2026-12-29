import assert from "node:assert/strict";
import {
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
} from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { escapeHtml } from "../src/board.ts";
import {
	createReceiver,
	hostName,
	limitedAddress,
	MAX_BODY_BYTES,
} from "../src/server.ts";
import { JsonlStore, MemoryStore } from "../src/store.ts";

const NOW = Date.UTC(2026, 11, 9, 3, 0, 0);

function uuidv7(ms: number): string {
	const b = randomBytes(16);
	let t = BigInt(ms);
	for (let i = 5; i >= 0; i--) {
		b[i] = Number(t & 0xffn);
		t >>= 8n;
	}
	b[6] = 0x70 | ((b[6] ?? 0) & 0x0f);
	b[8] = 0x80 | ((b[8] ?? 0) & 0x3f);
	const h = b.toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function rawPublic(key: KeyObject): string {
	const der = key.export({ format: "der", type: "spki" });
	return der.subarray(der.length - 32).toString("base64url");
}

const pair = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");

function update(overrides: Record<string, unknown> = {}) {
	const id = uuidv7(NOW);
	return {
		event_id: id,
		occurred_at: new Date(NOW).toISOString(),
		workstream: "billing-tables",
		source: { tool: "cli", session: "" },
		repository: "example.test/acme/web",
		kind: "workstream.update",
		data: {
			stage: "development",
			status: "on_track",
			note: "Migrating the tables",
		},
		...overrides,
	};
}

type Sent = {
	status: number;
	json: Record<string, unknown>;
	retryAfter: string | null;
};

let server: Server;
let base = "";
let store: MemoryStore;
let clock = NOW;

async function send(
	event: Record<string, unknown> | string,
	opts: {
		key?: KeyObject;
		keyId?: string;
		eventId?: string;
		timestamp?: number;
		contentType?: string;
		tamper?: boolean;
	} = {},
): Promise<Sent> {
	const body = typeof event === "string" ? event : JSON.stringify(event);
	const eventId =
		opts.eventId ??
		(typeof event === "string" ? uuidv7(NOW) : String(event.event_id));
	const ts = String(Math.floor((opts.timestamp ?? clock) / 1000));
	const sig = sign(
		null,
		Buffer.from(`${eventId}.${ts}.${body}`),
		opts.key ?? pair.privateKey,
	).toString("base64url");
	const res = await fetch(`${base}/v1/events`, {
		method: "POST",
		headers: {
			"Content-Type": opts.contentType ?? "application/json",
			"Musterward-Key": opts.keyId ?? "laptop",
			"Musterward-Timestamp": ts,
			"Musterward-Event-Id": eventId,
			"Musterward-Signature": `v1a=${sig}`,
		},
		body: opts.tamper ? `${body} ` : body,
	});
	return {
		status: res.status,
		json: (await res.json()) as Record<string, unknown>,
		retryAfter: res.headers.get("retry-after"),
	};
}

describe("reference receiver", () => {
	before(async () => {
		store = new MemoryStore();
		server = createServer(
			createReceiver({
				keys: { laptop: rawPublic(pair.publicKey) },
				store,
				now: () => clock,
				eventsPerHour: 50,
				requestsPerMinutePerAddress: 100_000,
				publicHosts: ["board.example.test"],
			}),
		);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	after(() => new Promise<void>((r) => server.close(() => r())));

	it("stores a signed event and answers 202", async () => {
		const e = update();
		const r = await send(e);
		assert.equal(r.status, 202);
		assert.deepEqual(r.json, { accepted: true, duplicate: false });
		assert.equal(store.all().at(-1)?.event.event_id, e.event_id);
	});

	it("treats the same event again as a retry, and a changed body as a conflict", async () => {
		const e = update();
		assert.equal((await send(e)).status, 202);
		const again = await send(e);
		assert.equal(again.status, 202);
		assert.equal(again.json.duplicate, true);
		const changed = await send({
			...e,
			data: { stage: "testing", status: "on_track" },
		});
		assert.equal(changed.status, 409);
	});

	it("refuses an unknown key, another computer's key, a tampered body and a stale clock", async () => {
		assert.equal((await send(update(), { keyId: "nobody" })).status, 401);
		assert.equal(
			(await send(update(), { key: stranger.privateKey })).status,
			401,
		);
		assert.equal((await send(update(), { tamper: true })).status, 401);
		assert.equal(
			(await send(update(), { timestamp: NOW - 301_000 })).status,
			401,
		);
	});

	it("refuses a body over 16 KB, and anything but JSON", async () => {
		const big = update({
			data: {
				stage: "design",
				status: "on_track",
				note: "x".repeat(MAX_BODY_BYTES),
			},
		});
		assert.equal((await send(big)).status, 413);
		assert.equal(
			(await send(update(), { contentType: "text/plain" })).status,
			415,
		);
		assert.equal((await send("{not json")).status, 400);
	});

	it("takes updates from every coding tool the protocol lists", async () => {
		for (const tool of ["claude-code", "codex", "grok-build", "antigravity"])
			assert.equal(
				(await send(update({ source: { tool, session: "" } }))).status,
				202,
				tool,
			);
	});

	it("refuses unknown fields, kinds and tools", async () => {
		const extra = await send(update({ extra: 1 }));
		assert.equal(extra.status, 422);
		assert.equal(extra.json.path, "event.extra");
		assert.equal((await send(update({ kind: "made.up" }))).status, 422);
		assert.equal(
			(await send(update({ source: { tool: "made-up", session: "" } }))).status,
			422,
		);
		assert.equal(
			(
				await send(
					update({
						data: {
							stage: "development",
							status: "on_track",
							secret_note: "x",
						},
					}),
				)
			).status,
			422,
		);
	});

	it("refuses a header event id that differs from the body's", async () => {
		const r = await send(update(), { eventId: uuidv7(NOW) });
		// The signature covers the header id, so it verifies; the mismatch is refused.
		assert.equal(r.status, 422);
		assert.equal(r.json.error, "event_id_mismatch");
	});

	it("refuses credential-shaped text without repeating it", async () => {
		const leaked = `ghp_${"a".repeat(36)}`;
		const r = await send(
			update({
				data: {
					stage: "development",
					status: "blocked",
					note: `token ${leaked}`,
				},
			}),
		);
		assert.equal(r.status, 422);
		assert.equal(r.json.error, "secret_refused");
		assert.ok(!JSON.stringify(r.json).includes(leaked));
	});

	it("accepts a well-formed question and refuses one with two recommendations", async () => {
		const options = [
			{ key: "a", label: "Ship it", description: "", recommended: true },
			{ key: "b", label: "Wait", description: "", recommended: false },
		];
		const q = update({
			kind: "agent.question",
			data: { prompt: "Ship the change?", problem: "It is ready.", options },
		});
		assert.equal((await send(q)).status, 202);
		const two = update({
			kind: "agent.question",
			data: {
				prompt: "Ship the change?",
				problem: "It is ready.",
				options: options.map((o) => ({ ...o, recommended: true })),
			},
		});
		assert.equal((await send(two)).status, 422);
	});

	it("limits each key per hour", async () => {
		clock = NOW + 3_600_000;
		const statuses: number[] = [];
		for (let i = 0; i < 51; i++)
			statuses.push((await send(update({ event_id: uuidv7(NOW) }))).status);
		assert.equal(statuses.filter((s) => s === 202).length, 50);
		assert.equal(statuses.at(-1), 429);
		// It says when the hour, and so the allowance, starts again.
		const left = Math.ceil((3_600_000 - (clock % 3_600_000)) / 1000);
		assert.equal((await send(update())).retryAfter, String(left));
		clock = NOW;
	});

	it("counts a signed but refused event against the key's allowance", async () => {
		clock = NOW + 2 * 3_600_000;
		for (let i = 0; i < 50; i++)
			await send(update({ event_id: uuidv7(NOW), extra: i }));
		assert.equal((await send(update({ event_id: uuidv7(NOW) }))).status, 429);
		clock = NOW;
	});

	it("answers only to allowed host names", async () => {
		const port = new URL(base).port;
		const get = (host: string) =>
			new Promise<number>((resolve, reject) => {
				const r = request(
					{ host: "127.0.0.1", port, path: "/", headers: { Host: host } },
					(res) => {
						res.resume();
						resolve(res.statusCode ?? 0);
					},
				);
				r.on("error", reject);
				r.end();
			});
		assert.equal(await get("rebind.attacker.test"), 421);
		assert.equal(await get(`localhost:${port}`), 200);
		assert.equal(await get("board.example.test"), 200);
		assert.equal(hostName("[::1]:8080"), "[::1]");
		assert.equal(hostName("bad host"), null);
	});

	it("shows the board with every value escaped, and no script", async () => {
		await send(
			update({
				workstream: "escape-check",
				data: {
					stage: "design",
					status: "on_track",
					note: "<script>alert(1)</script>",
				},
			}),
		);
		const res = await fetch(`${base}/`);
		const html = await res.text();
		assert.equal(res.status, 200);
		assert.match(
			res.headers.get("content-security-policy") ?? "",
			/default-src 'none'/,
		);
		assert.ok(html.includes(escapeHtml("<script>alert(1)</script>")));
		assert.ok(!html.includes("<script>"));
	});

	it("answers 405 and 404 where nothing lives", async () => {
		assert.equal((await fetch(`${base}/v1/events`)).status, 405);
		assert.equal((await fetch(`${base}/v1/directive`)).status, 404);
	});
});

describe("address limit", () => {
	async function attempts(
		trustProxy: boolean,
		forwarded: (i: number) => string | undefined,
		n: number,
	): Promise<number[]> {
		const srv = createServer(
			createReceiver({
				keys: { laptop: rawPublic(pair.publicKey) },
				store: new MemoryStore(),
				now: () => NOW,
				requestsPerMinutePerAddress: 3,
				trustProxy,
			}),
		);
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
		const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/events`;
		const statuses: number[] = [];
		for (let i = 0; i < n; i++) {
			const headers: Record<string, string> = {
				"Content-Type": "application/json",
				"Musterward-Key": "nobody",
			};
			const xff = forwarded(i);
			if (xff) headers["X-Forwarded-For"] = xff;
			statuses.push(
				(await fetch(url, { method: "POST", headers, body: "{}" })).status,
			);
		}
		await new Promise<void>((r) => srv.close(() => r()));
		return statuses;
	}

	it("does not limit requests from this computer, so a proxy's address is never shut out", async () => {
		assert.deepEqual(
			await attempts(false, () => undefined, 5),
			[401, 401, 401, 401, 401],
		);
		// Without trustProxy a forwarded header is ignored, so it cannot be used to dodge or aim the limit.
		assert.deepEqual(
			await attempts(false, () => "203.0.113.5", 5),
			[401, 401, 401, 401, 401],
		);
	});

	it("behind a trusted proxy, counts each client separately, failed attempts included", async () => {
		const statuses = await attempts(
			true,
			(i) => (i < 4 ? "198.51.100.9, 203.0.113.5" : "203.0.113.6"),
			5,
		);
		assert.deepEqual(statuses, [401, 401, 401, 429, 401]);
	});

	it("reads the proxy's own entry, the last one", () => {
		assert.equal(
			limitedAddress("127.0.0.1", "198.51.100.1, 203.0.113.5", true),
			"203.0.113.5",
		);
		assert.equal(limitedAddress("::ffff:127.0.0.1", undefined, true), null);
		assert.equal(limitedAddress("127.0.0.1", "203.0.113.5", false), null);
		assert.equal(limitedAddress("192.0.2.7", "203.0.113.5", true), "192.0.2.7");
	});
});

describe("file store", () => {
	it("keeps events across restarts and still spots duplicates", () => {
		const file = join(mkdtempSync(join(tmpdir(), "receiver-")), "events.jsonl");
		const e = update();
		const parsed = {
			...e,
			kind: "workstream.update" as const,
			data: e.data,
		} as never;
		const body = Buffer.from(JSON.stringify(e));
		assert.equal(
			new JsonlStore(file).put("laptop", body, parsed, NOW),
			"stored",
		);
		const reopened = new JsonlStore(file);
		assert.equal(reopened.all().length, 1);
		assert.equal(reopened.put("laptop", body, parsed, NOW), "duplicate");
		assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
	});

	it("loses only the line a crash cut short, never the next one", () => {
		const file = join(mkdtempSync(join(tmpdir(), "receiver-")), "events.jsonl");
		writeFileSync(file, '{"received_at":"2026-01-');
		const e = update();
		const body = Buffer.from(JSON.stringify(e));
		const put = new JsonlStore(file).put("laptop", body, e as never, NOW);
		assert.equal(put, "stored");
		assert.equal(new JsonlStore(file).all().length, 1);
	});
});

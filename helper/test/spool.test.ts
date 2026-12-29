import {
	existsSync,
	mkdirSync,
	readdirSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/index.ts";
import {
	listSpool,
	SPOOL_MAX_AGE_MS,
	SPOOL_MAX_FILES,
	type SpoolEntry,
	spoolDir,
	writeSpool,
} from "../src/spool.ts";
import {
	allFiles,
	deadOrigin,
	mode,
	read,
	startStub,
	tempHome,
	testDeps,
} from "./helpers.ts";
import { initFileKey } from "./sign.test.ts";

const SIX_HOURS = 6 * 60 * 60_000;

const sendArgs = (...extra: string[]) => [
	"send",
	"--key-id",
	"mwk_test",
	"--workstream",
	"checkout-port",
	"--stage",
	"development",
	"--status",
	"on_track",
	"--note",
	"Halfway there.",
	...extra,
];

function spooled(home: string): string[] {
	const dir = join(home, ".musterward", "spool");
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((n) => n.endsWith(".json"));
}

function rejected(home: string): string[] {
	const dir = join(home, ".musterward", "spool", "rejected");
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((n) => n.endsWith(".json"));
}

function callLog(home: string): Array<Record<string, unknown>> {
	const dir = join(home, ".musterward", "log");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.flatMap((n) => read(join(dir, n)).trim().split("\n"))
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("spool", () => {
	let h: ReturnType<typeof tempHome>;
	let pub: string;

	beforeEach(async () => {
		h = tempHome();
		pub = await initFileKey(testDeps(h.home, undefined));
	});

	afterEach(() => h.cleanup());

	it("a network error spools <event_id>.json at 0600, waits 1 s then 5 s, and exits 0", async () => {
		const d = testDeps(h.home, await deadOrigin());
		const code = await main(sendArgs(), d);
		expect(code).toBe(0);
		expect(d.sleeps).toEqual([1000, 5000]);
		const files = spooled(h.home);
		expect(files).toHaveLength(1);
		const file = join(h.home, ".musterward", "spool", files[0] ?? "");
		expect(mode(join(h.home, ".musterward"))).toBe(0o700);
		expect(mode(join(h.home, ".musterward", "spool"))).toBe(0o700);
		expect(mode(file)).toBe(0o600);
		const entry = JSON.parse(read(file)) as SpoolEntry;
		const body = JSON.parse(entry.body) as { event_id: string };
		expect(files[0]).toBe(`${body.event_id}.json`);
		// The event body and where to send it, never a signature or a key.
		expect(Object.keys(entry).sort()).toEqual(
			["body", "key_id", "label", "origin", "spooled_at", "v"].sort(),
		);
		expect(read(file)).not.toMatch(/v1a=|signature/i);
		// No temporary file is left behind by the atomic write.
		expect(
			readdirSync(join(h.home, ".musterward", "spool")).filter((n) =>
				n.endsWith(".tmp"),
			),
		).toEqual([]);
	});

	it("send never waits past about 10 s in total", async () => {
		let clock = 0;
		const start = Date.now();
		const timeouts: number[] = [];
		const d = testDeps(h.home, await deadOrigin(), {
			now: () => start + clock,
			sleep: async (ms) => {
				clock += ms;
			},
			// Every attempt hangs until its own timeout, which the clock charges.
			timeout: (ms) => {
				timeouts.push(ms);
				clock += ms;
				return AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
			},
			fetch: async () => {
				throw new DOMException("timed out", "TimeoutError");
			},
		});
		expect(await main(sendArgs(), d)).toBe(0);
		expect(timeouts.length).toBeGreaterThanOrEqual(2);
		expect(clock).toBeLessThanOrEqual(10_000);
		expect(spooled(h.home)).toHaveLength(1);
	});

	it("an event spooled 6 hours ago flushes with a fresh timestamp and its original occurred_at, once", async () => {
		const sixHoursAgo = Date.now() - SIX_HOURS;
		const away = await deadOrigin();
		const offline = testDeps(h.home, away, {
			now: () => sixHoursAgo,
		});
		expect(await main(sendArgs(), offline)).toBe(0);
		const [file] = spooled(h.home);
		const entry = JSON.parse(
			read(join(h.home, ".musterward", "spool", file ?? "")),
		) as SpoolEntry;
		const original = JSON.parse(entry.body) as {
			event_id: string;
			occurred_at: string;
		};
		expect(Date.parse(original.occurred_at)).toBeLessThan(
			Date.now() - SIX_HOURS + 60_000,
		);

		const stub = await startStub(pub, away);
		try {
			const d = testDeps(h.home, stub.origin);
			expect(await main(["spool", "--flush"], d)).toBe(0);
			expect(stub.requests).toHaveLength(1);
			const r = stub.requests[0];
			expect(r?.verified).toEqual({ ok: true });
			const ts = Number(r?.headers["musterward-timestamp"]);
			expect(Math.abs(ts - Date.now() / 1000)).toBeLessThan(60);
			expect(r?.json?.event_id).toBe(original.event_id);
			expect(r?.headers["musterward-event-id"]).toBe(original.event_id);
			expect(r?.json?.occurred_at).toBe(original.occurred_at);
			// Byte for byte the body that was spooled, so the server dedupes it.
			expect(r?.body).toBe(entry.body);
			expect(spooled(h.home)).toEqual([]);

			expect(await main(["spool", "--flush"], d)).toBe(0);
			expect(stub.requests).toHaveLength(1);
		} finally {
			await stub.close();
		}
	});

	it("a 429 keeps the event in the spool and honours Retry-After", async () => {
		const away = await deadOrigin();
		const offline = testDeps(h.home, away);
		await main(sendArgs(), offline);
		expect(spooled(h.home)).toHaveLength(1);
		const stub = await startStub(pub, away);
		try {
			stub.respond(() => ({ status: 429, headers: { "Retry-After": "7" } }));
			const d = testDeps(h.home, stub.origin);
			expect(await main(["spool", "--flush"], d)).toBe(0);
			// Backoff 1 s, 5 s, 30 s, each at least the 7 s the server asked for.
			expect(d.sleeps).toEqual([7000, 7000, 30_000]);
			expect(stub.requests).toHaveLength(4);
			expect(spooled(h.home)).toHaveLength(1);
		} finally {
			await stub.close();
		}
	});

	it("send honours Retry-After within its budget and sends", async () => {
		const stub = await startStub(pub);
		try {
			let n = 0;
			stub.respond((r) =>
				n++ === 0
					? { status: 503, headers: { "Retry-After": "2" } }
					: r.verified?.ok
						? { status: 202 }
						: { status: 401 },
			);
			const d = testDeps(h.home, stub.origin);
			expect(await main(sendArgs(), d)).toBe(0);
			expect(d.sleeps).toEqual([2000]);
			expect(stub.requests).toHaveLength(2);
			expect(spooled(h.home)).toEqual([]);
		} finally {
			await stub.close();
		}
	});

	it("send spools at once when Retry-After is past its budget", async () => {
		const stub = await startStub(pub);
		try {
			stub.respond(() => ({ status: 503, headers: { "Retry-After": "120" } }));
			const d = testDeps(h.home, stub.origin);
			expect(await main(sendArgs(), d)).toBe(0);
			expect(d.sleeps).toEqual([]);
			expect(stub.requests).toHaveLength(1);
			expect(spooled(h.home)).toHaveLength(1);
		} finally {
			await stub.close();
		}
	});

	for (const status of [401, 403, 413, 422]) {
		it(`a ${status} is not retried: the event moves to spool/rejected and the call is logged`, async () => {
			const stub = await startStub(pub);
			try {
				stub.respond(() => ({ status, body: '{"error":"x"}' }));
				const d = testDeps(h.home, stub.origin);
				expect(await main(sendArgs(), d)).toBe(1);
				expect(stub.requests).toHaveLength(1);
				expect(d.sleeps).toEqual([]);
				expect(spooled(h.home)).toEqual([]);
				expect(rejected(h.home)).toHaveLength(1);
				expect(mode(join(h.home, ".musterward", "spool", "rejected"))).toBe(
					0o700,
				);
				const log = callLog(h.home);
				expect(log.at(-1)).toMatchObject({
					command: "send",
					method: "POST",
					path: "/v1/events",
					status,
					outcome: "rejected",
				});
				// A refused event is never flushed again.
				expect(await main(["spool", "--flush"], d)).toBe(0);
				expect(stub.requests).toHaveLength(1);
			} finally {
				await stub.close();
			}
		});
	}

	it("logs every call at 0600, with ids and sizes but never note text or keys", async () => {
		const stub = await startStub(pub);
		try {
			const d = testDeps(h.home, stub.origin);
			await main(sendArgs(), d);
			const dir = join(h.home, ".musterward", "log");
			expect(mode(dir)).toBe(0o700);
			const [name] = readdirSync(dir);
			expect(name).toMatch(/^calls-\d{4}-\d{2}\.jsonl$/);
			expect(mode(join(dir, name ?? ""))).toBe(0o600);
			const [entry] = callLog(h.home);
			expect(entry).toMatchObject({
				command: "send",
				method: "POST",
				path: "/v1/events",
				status: 202,
				outcome: "accepted",
			});
			expect(entry?.event_id).toBe(stub.requests[0]?.json?.event_id);
			expect(entry?.bytes).toBe(
				Buffer.byteLength(stub.requests[0]?.body ?? ""),
			);
			expect(read(join(dir, name ?? ""))).not.toContain("Halfway");
		} finally {
			await stub.close();
		}
	});

	it("is bounded: past 30 days or 1,000 files the oldest are dropped and logged", async () => {
		const now = Date.now();
		const body = (id: string) =>
			JSON.stringify({
				event_id: id,
				occurred_at: new Date(now).toISOString().replace(/\.\d+Z$/, "Z"),
				kind: "session.heartbeat",
				workstream: "w",
				source: { tool: "cli", session: "" },
				data: {},
			});
		const id = (n: number) =>
			`01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
		const entry = (n: number, at: number) => ({
			v: 1 as const,
			key_id: "mwk_test",
			label: "default",
			origin: "https://ingest.example.test",
			spooled_at: new Date(at).toISOString(),
			body: body(id(n)),
		});
		const d = testDeps(h.home, undefined);
		writeSpool(d, id(0), entry(0, now - SPOOL_MAX_AGE_MS - 60_000));
		// The files already there are laid down directly, in the spool's own
		// format: a thousand durable writes (each one synced to disk) made
		// this test take 40 s on a busy host, past its limit. The write that
		// crosses the cap goes through writeSpool, which is what bounds it.
		const dir = spoolDir(h.home);
		for (let n = 1; n < SPOOL_MAX_FILES + 5; n++)
			writeFileSync(
				join(dir, `${id(n)}.json`),
				JSON.stringify(entry(n, now - 10_000_000 + n)),
				{ mode: 0o600 },
			);
		const last = SPOOL_MAX_FILES + 5;
		writeSpool(d, id(last), entry(last, now - 10_000_000 + last));
		const left = listSpool(d).map((e) => e.eventId);
		expect(left).toHaveLength(SPOOL_MAX_FILES);
		expect(left).not.toContain(id(0));
		for (let n = 1; n <= 5; n++) expect(left).not.toContain(id(n));
		expect(left).toContain(id(6));
		expect(left).toContain(id(SPOOL_MAX_FILES + 5));
		const drops = callLog(h.home).filter((e) => e.outcome === "dropped");
		expect(drops.map((e) => e.event_id).sort()).toEqual(
			[0, 1, 2, 3, 4, 5].map(id).sort(),
		);
	}, 30_000);

	it("two flushes at once send each event once", async () => {
		const away = await deadOrigin();
		const offline = testDeps(h.home, away);
		for (let i = 0; i < 5; i++) await main(sendArgs(), offline);
		expect(spooled(h.home)).toHaveLength(5);
		const stub = await startStub(pub, away);
		try {
			const a = testDeps(h.home, stub.origin);
			const b = testDeps(h.home, stub.origin);
			const codes = await Promise.all([
				main(["spool", "--flush"], a),
				main(["spool", "--flush"], b),
			]);
			expect(codes).toEqual([0, 0]);
			const ids = stub.requests.map((r) => r.json?.event_id);
			expect(ids).toHaveLength(5);
			expect(new Set(ids).size).toBe(5);
			expect(spooled(h.home)).toEqual([]);
		} finally {
			await stub.close();
		}
	});

	it("a lock held by a live process makes flush wait its turn; a stale one is taken over", async () => {
		const away = await deadOrigin();
		const offline = testDeps(h.home, away);
		await main(sendArgs(), offline);
		const stub = await startStub(pub, away);
		try {
			const lock = join(spoolDir(h.home), ".lock");
			writeFileSync(lock, JSON.stringify({ pid: process.pid }), {
				mode: 0o600,
			});
			const d = testDeps(h.home, stub.origin);
			expect(await main(["spool", "--flush"], d)).toBe(0);
			expect(stub.requests).toHaveLength(0);
			expect(d.stderr.join("\n")).toMatch(/already/i);

			// A dead process's lock, or one older than an hour, does not block.
			const old = (Date.now() - 2 * 60 * 60_000) / 1000;
			utimesSync(lock, old, old);
			expect(await main(["spool", "--flush"], d)).toBe(0);
			expect(stub.requests).toHaveLength(1);
			expect(existsSync(lock)).toBe(false);
		} finally {
			await stub.close();
		}
	});

	it("lists what waits, without notes or titles", async () => {
		const away = await deadOrigin();
		const offline = testDeps(h.home, away);
		await main(sendArgs("--title", "Secret plan name"), offline);
		const d = testDeps(h.home, undefined);
		expect(await main(["spool"], d)).toBe(0);
		const out = d.stdout.join("\n");
		expect(out).toMatch(/1 event waiting/);
		expect(out).toContain("checkout-port");
		expect(out).not.toContain("Halfway");
		expect(out).not.toContain("Secret plan");
	});

	it("ignores stray files and refuses a spooled body that was edited", async () => {
		const away = await deadOrigin();
		const offline = testDeps(h.home, away);
		await main(sendArgs(), offline);
		const dir = spoolDir(h.home);
		mkdirSync(join(dir, "elsewhere"), { recursive: true });
		writeFileSync(join(dir, "notes.txt"), "hello");
		const [file] = spooled(h.home);
		const path = join(dir, file ?? "");
		const entry = JSON.parse(read(path)) as SpoolEntry;
		const tampered = JSON.parse(entry.body) as Record<string, unknown>;
		tampered.data = { stage: "testing", status: "done", diff: "+secret" };
		writeFileSync(
			path,
			JSON.stringify({ ...entry, body: JSON.stringify(tampered) }),
		);
		const stub = await startStub(pub, away);
		try {
			const d = testDeps(h.home, stub.origin);
			expect(await main(["spool", "--flush"], d)).toBe(0);
			expect(stub.requests).toHaveLength(0);
			expect(rejected(h.home)).toHaveLength(1);
			expect(allFiles(dir).some((f) => f.endsWith("notes.txt"))).toBe(true);
		} finally {
			await stub.close();
		}
	});
});

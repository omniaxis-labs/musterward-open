import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/index.ts";
import { newKeyPair } from "../src/keys.ts";
import { ingestUrl, signRequest, uuidv7 } from "../src/sign.ts";
import {
	allFiles,
	read,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
	verifyRequest,
} from "./helpers.ts";

const UUID_V7 =
	/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** `mw-push init` into a file store; returns the printed public key. */
export async function initFileKey(d: TestDeps, label = "default") {
	const code = await main(["init", "--label", label, "--store", "file"], d);
	expect(code).toBe(0);
	const pub = d.stdout.at(-1) ?? "";
	expect(pub).toMatch(/^[A-Za-z0-9_-]{43}$/);
	d.stdout.length = 0;
	return pub;
}

describe("signRequest", () => {
	it("signs event_id.timestamp.body so a receiver accepts it", () => {
		const { privateKey, publicKeyB64 } = newKeyPair();
		const nowMs = 1_800_000_000_000;
		const eventId = uuidv7(nowMs);
		const body = `{"event_id":"${eventId}"}`;
		const req = signRequest({
			url: new URL("https://ingest.example.test/v1/events"),
			keyId: "mwk_abc",
			privateKey,
			eventId,
			body,
			nowMs,
		});
		expect(req.method).toBe("POST");
		expect(req.url).toBe("https://ingest.example.test/v1/events");
		expect(req.headers["Content-Type"]).toBe("application/json");
		expect(req.headers["Musterward-Key"]).toBe("mwk_abc");
		expect(req.headers["Musterward-Event-Id"]).toBe(eventId);
		expect(req.headers["Musterward-Timestamp"]).toBe("1800000000");
		const sig = req.headers["Musterward-Signature"] ?? "";
		expect(sig.startsWith("v1a=")).toBe(true);
		expect(
			verifyRequest({
				keyId: "mwk_abc",
				timestamp: req.headers["Musterward-Timestamp"] ?? "",
				signature: sig.slice(4),
				eventId,
				rawBody: new TextEncoder().encode(body),
				publicKeyB64,
				nowMs,
			}),
		).toEqual({ ok: true });
	});
});

describe("uuidv7", () => {
	it("is a lowercase UUIDv7 carrying the millisecond time", () => {
		const id = uuidv7(1_800_000_000_123);
		expect(id).toMatch(UUID_V7);
		expect(Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(
			1_800_000_000_123,
		);
		expect(uuidv7(1)).not.toBe(uuidv7(1));
	});
});

describe("ingestUrl: one destination only", () => {
	it("takes an https origin, or http on a loopback host", () => {
		expect(ingestUrl("https://ingest.example.test")).toEqual({
			ok: true,
			url: new URL("https://ingest.example.test/v1/events"),
		});
		expect(ingestUrl("https://ingest.example.test/").ok).toBe(true);
		expect(ingestUrl("http://127.0.0.1:4010").ok).toBe(true);
		expect(ingestUrl("http://localhost:4010").ok).toBe(true);
		expect(ingestUrl("http://[::1]:4010").ok).toBe(true);
	});

	it("refuses anything else", () => {
		for (const bad of [
			undefined,
			"",
			"ingest.example.test",
			"http://ingest.example.test",
			"ftp://ingest.example.test",
			"https://ingest.example.test/v1/events",
			"https://ingest.example.test/?a=1",
			"https://ingest.example.test/#x",
			"https://user:pw@ingest.example.test",
		]) {
			expect(ingestUrl(bad).ok, String(bad)).toBe(false);
		}
	});
});

describe("mw-push send", () => {
	let h: ReturnType<typeof tempHome>;
	let stub: Stub;
	let d: TestDeps;
	let pub: string;

	beforeEach(async () => {
		h = tempHome();
		const probe = testDeps(h.home, undefined);
		pub = await initFileKey(probe);
		stub = await startStub(pub);
		d = testDeps(h.home, stub.origin);
	});

	afterEach(async () => {
		await stub.close();
		h.cleanup();
	});

	it("posts a signed update that a receiver accepts", async () => {
		const code = await main(
			[
				"send",
				"--key-id",
				"mwk_test",
				"--workstream",
				"checkout-port",
				"--stage",
				"development",
				"--status",
				"on_track",
				"--title",
				"Checkout port",
				"--note",
				"Tests pass.",
			],
			d,
		);
		expect(code).toBe(0);
		expect(stub.requests).toHaveLength(1);
		const r = stub.requests[0];
		expect(r?.method).toBe("POST");
		expect(r?.path).toBe("/v1/events");
		expect(r?.verified).toEqual({ ok: true });
		expect(r?.headers["content-type"]).toBe("application/json");
		expect(r?.headers["musterward-key"]).toBe("mwk_test");
		expect(r?.headers["musterward-timestamp"]).toMatch(/^\d{10}$/);
		expect(r?.headers["musterward-event-id"]).toBe(r?.json?.event_id);
		expect(r?.json?.event_id).toMatch(UUID_V7);
		expect(r?.json).toMatchObject({
			kind: "workstream.update",
			workstream: "checkout-port",
			source: { tool: "cli", session: "" },
			data: {
				stage: "development",
				status: "on_track",
				title: "Checkout port",
				note: "Tests pass.",
			},
		});
		expect(String(r?.json?.occurred_at)).toMatch(
			/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
		);
		// Sent, so nothing waits in the spool and stdout stays empty for hooks.
		expect(
			existsSync(join(h.home, ".musterward", "spool"))
				? allFiles(join(h.home, ".musterward", "spool")).filter((f) =>
						f.endsWith(".json"),
					)
				: [],
		).toEqual([]);
		expect(d.stdout).toEqual([]);
	});

	it("sends a heartbeat with only the envelope", async () => {
		const code = await main(
			[
				"send",
				"--key-id",
				"mwk_test",
				"--workstream",
				"checkout-port",
				"--heartbeat",
				"--tool",
				"claude-code",
				"--session",
				"checkout-port-session",
			],
			d,
		);
		expect(code).toBe(0);
		expect(stub.requests[0]?.json).toMatchObject({
			kind: "session.heartbeat",
			source: { tool: "claude-code", session: "checkout-port-session" },
			data: {},
		});
	});

	it("--codex keeps only type and thread-id from the JSON", async () => {
		const codex = JSON.stringify({
			type: "agent-turn-complete",
			"thread-id": "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
			"turn-id": "turn-77",
			cwd: "/srv/someone/private-project",
			"input-messages": ["Rename the payroll module"],
			"last-assistant-message": "I renamed payroll.ts",
		});
		const code = await main(
			[
				"send",
				"--key-id",
				"mwk_test",
				"--workstream",
				"checkout-port",
				"--codex",
				codex,
			],
			d,
		);
		expect(code).toBe(0);
		const r = stub.requests[0];
		expect(r?.verified).toEqual({ ok: true });
		// After a turn, Codex sends the branch's status.
		expect(r?.json).toMatchObject({
			kind: "session.status",
			data: { moment: "turn", title: "Checkout port" },
			source: {
				tool: "codex",
				session: "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
			},
		});
		expect(Object.keys(r?.json?.data as object).sort()).toEqual([
			"moment",
			"title",
		]);
		for (const dropped of [
			"turn-77",
			"private-project",
			"payroll",
			"input-messages",
			"agent-turn-complete",
		]) {
			expect(r?.body).not.toContain(dropped);
		}
	});

	it("--codex refuses JSON that is not an object with a string type", async () => {
		for (const bad of ["not json", "[]", '{"thread-id":"x"}', '{"type":7}']) {
			const code = await main(
				["send", "--key-id", "k", "--workstream", "w", "--codex", bad],
				d,
			);
			expect(code, bad).toBe(2);
		}
		expect(stub.requests).toHaveLength(0);
	});

	it("--dry-run prints the exact request and sends nothing", async () => {
		const code = await main(
			[
				"send",
				"--key-id",
				"mwk_test",
				"--workstream",
				"checkout-port",
				"--heartbeat",
				"--dry-run",
			],
			d,
		);
		expect(code).toBe(0);
		expect(stub.requests).toHaveLength(0);
		const printed = d.stdout.join("\n");
		expect(printed).toContain(`POST ${stub.origin}/v1/events`);
		expect(printed).toMatch(/^Musterward-Key: mwk_test$/m);
		expect(printed).toMatch(/^Musterward-Timestamp: \d{10}$/m);
		expect(printed).toMatch(/^Musterward-Event-Id: [0-9a-f-]{36}$/m);
		expect(printed).toMatch(/^Musterward-Signature: v1a=[A-Za-z0-9_-]{86}$/m);
		expect(printed).toMatch(/^Content-Type: application\/json$/m);
		expect(printed).toMatch(/^\{"event_id":.*\}$/m);
		expect(existsSync(join(h.home, ".musterward", "spool"))).toBe(false);
	});

	it("refuses secret-shaped text, naming the field and never the value", async () => {
		const token = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`;
		const code = await main(
			[
				"send",
				"--key-id",
				"mwk_test",
				"--workstream",
				"checkout-port",
				"--stage",
				"testing",
				"--status",
				"blocked",
				"--note",
				`stuck on ${token}`,
			],
			d,
		);
		expect(code).toBe(2);
		const said = d.stderr.join("\n");
		expect(said).toMatch(/note/);
		expect(said).not.toContain(token);
		expect(said).not.toContain("stuck on");
		expect(stub.requests).toHaveLength(0);
		expect(existsSync(join(h.home, ".musterward", "spool"))).toBe(false);
	});

	it("refuses an event the schema would refuse, naming the field", async () => {
		const cases: Array<[string[], RegExp]> = [
			[["--stage", "shipping", "--status", "on_track"], /stage/],
			[["--stage", "testing", "--status", "fine"], /status/],
			[["--stage", "testing"], /status/],
			[["--stage", "testing", "--status", "done", "--title", "x"], /title/],
			[
				["--stage", "testing", "--status", "done", "--note", "n".repeat(601)],
				/note/,
			],
		];
		for (const [extra, field] of cases) {
			d.stderr.length = 0;
			const code = await main(
				["send", "--key-id", "k", "--workstream", "checkout-port", ...extra],
				d,
			);
			expect(code, extra.join(" ")).toBe(2);
			expect(d.stderr.join("\n"), extra.join(" ")).toMatch(field);
		}
		const badSlug = await main(
			["send", "--key-id", "k", "--workstream", "Not A Slug", "--heartbeat"],
			d,
		);
		expect(badSlug).toBe(2);
		expect(d.stderr.join("\n")).toMatch(/workstream/);
		expect(stub.requests).toHaveLength(0);
	});

	it("refuses an unknown option and a missing key id", async () => {
		expect(
			await main(
				["send", "--workstream", "w", "--heartbeat", "--url", "https://x.test"],
				d,
			),
		).toBe(2);
		expect(await main(["send", "--workstream", "w", "--heartbeat"], d)).toBe(2);
		expect(stub.requests).toHaveLength(0);
	});

	it("refuses to start without a valid MW_INGEST_ORIGIN", async () => {
		for (const origin of [undefined, "http://ingest.example.test"]) {
			const dd = testDeps(h.home, origin);
			const code = await main(
				["send", "--key-id", "k", "--workstream", "w", "--heartbeat"],
				dd,
			);
			expect(code).toBe(2);
			expect(dd.stderr.join("\n")).toMatch(/MW_INGEST_ORIGIN/);
		}
	});

	it("does not follow a redirect to another host", async () => {
		const other = await startStub(pub);
		try {
			stub.respond(() => ({
				status: 307,
				headers: { Location: `${other.origin}/v1/events` },
			}));
			const code = await main(
				["send", "--key-id", "mwk_test", "--workstream", "w", "--heartbeat"],
				d,
			);
			expect(code).toBe(1);
			expect(stub.requests).toHaveLength(1);
			expect(other.requests).toHaveLength(0);
			expect(d.sleeps).toEqual([]);
		} finally {
			await other.close();
		}
	});

	it("never puts the private key in output, the log or the spool", async () => {
		const seed = read(join(h.home, ".musterward", "keys", "default")).trim();
		await main(
			[
				"send",
				"--key-id",
				"mwk_test",
				"--workstream",
				"w",
				"--heartbeat",
				"--dry-run",
			],
			d,
		);
		stub.respond(() => ({ status: 503, headers: { "Retry-After": "1" } }));
		await main(
			["send", "--key-id", "mwk_test", "--workstream", "w", "--heartbeat"],
			d,
		);
		await main(["spool"], d);
		const keyFile = join(h.home, ".musterward", "keys", "default");
		for (const f of allFiles(h.home).filter((f) => f !== keyFile)) {
			expect(read(f), f).not.toContain(seed);
		}
		expect([...d.stdout, ...d.stderr].join("\n")).not.toContain(seed);
	});
});

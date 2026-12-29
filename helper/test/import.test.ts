import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkEvent, UUID_V7 } from "../src/event.ts";
import { boardEvents, eventIdFor, IMPORT_PACE_MS } from "../src/import.ts";
import { main } from "../src/index.ts";
import { tempHome, testDeps } from "./helpers.ts";
import { initFileKey } from "./sign.test.ts";

const SAMPLE = join(import.meta.dirname, "fixtures", "board-sample.json");
const NOW = Date.parse("2026-11-03T00:00:00Z");

/** The six events the sample holds, oldest first. */
const EXPECTED_TIMES = [
	"2026-11-01T09:00:00.000Z",
	"2026-11-01T10:30:00.000Z",
	"2026-11-01T12:00:00.000Z",
	"2026-11-01T14:00:00.000Z",
	"2026-11-02T06:00:00.000Z",
	"2026-11-02T07:00:00.000Z",
];

type Sent = { id: string; body: Record<string, unknown> };

/** A fake ingest endpoint: records each event and answers 202. */
function fakeIngest(status = 202) {
	const sent: Sent[] = [];
	const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		const headers = init?.headers as Record<string, string>;
		sent.push({
			id: headers["Musterward-Event-Id"] ?? "",
			body: JSON.parse(String(init?.body)),
		});
		return new Response(null, { status });
	}) as typeof globalThis.fetch;
	return { sent, fetch };
}

const sample = () => JSON.parse(readFileSync(SAMPLE, "utf8"));

describe("boardEvents", () => {
	it("makes one event per history entry and the current state, with the original times", () => {
		const r = boardEvents(sample(), { nowMs: NOW });
		expect(r.skipped).toBe(0);
		expect(r.events.map((e) => e.occurred_at)).toEqual(EXPECTED_TIMES);
		for (const e of r.events) expect(checkEvent(e, NOW).ok).toBe(true);
	});

	it("maps program to programme, pr to a number and migrations to a list, and drops every other field", () => {
		const [first] = boardEvents(sample(), { nowMs: NOW }).events;
		expect(first).toMatchObject({
			kind: "workstream.update",
			workstream: "checkout-port",
			source: { tool: "cli", session: "board-import" },
		});
		expect(first?.data).toEqual({
			stage: "planning",
			status: "on_track",
			title: "Checkout port",
			programme: "Storefront",
			next: "Wire the refund button",
			owner_action: "",
			note: "Scoped the port.",
			branch: "feat/checkout-port",
			pr: 15,
			migrations: ["20261101090000", "20261101090500"],
		});
		const all = JSON.stringify(boardEvents(sample(), { nowMs: NOW }).events);
		for (const unknown of ["Rowan", "estimate", "payments", "assignee"])
			expect(all).not.toContain(unknown);
	});

	it("sends the current state only when it differs from the last entry", () => {
		const events = boardEvents(sample(), { nowMs: NOW }).events;
		const search = events.filter((e) => e.workstream === "search-index");
		expect(search.map((e) => [e.data.stage, e.data.status])).toEqual([
			["development", "on_track"],
			["testing", "on_track"],
			["testing", "blocked"],
		]);
		expect(search[2]?.data.note).toBeUndefined();
	});

	it("puts a workstream prefix in front of the slug", () => {
		const events = boardEvents(sample(), {
			nowMs: NOW,
			prefix: "Acme Web",
		}).events;
		expect(new Set(events.map((e) => e.workstream))).toEqual(
			new Set(["acme-web-checkout-port", "acme-web-search-index"]),
		);
	});

	it("gives each event a valid UUIDv7 made from its own time, the same on every run", () => {
		const a = boardEvents(sample(), { nowMs: NOW }).events;
		const b = boardEvents(sample(), { nowMs: NOW + 60_000 }).events;
		expect(a.map((e) => e.event_id)).toEqual(b.map((e) => e.event_id));
		expect(new Set(a.map((e) => e.event_id)).size).toBe(a.length);
		for (const e of a) {
			expect(e.event_id).toMatch(UUID_V7);
			const ms = Number.parseInt(e.event_id.replace(/-/g, "").slice(0, 12), 16);
			expect(new Date(ms).toISOString()).toBe(e.occurred_at);
		}
		const at = "2026-11-01T09:00:00Z";
		const id = (o: Partial<Parameters<typeof eventIdFor>[0]> = {}) =>
			eventIdFor({
				itemId: "x",
				at,
				stage: "testing",
				status: "on_track",
				note: "Hi.",
				ms: 0,
				...o,
			});
		// An exact repeat keeps its id; any difference gives another.
		expect(id()).toBe(id());
		for (const o of [
			{ itemId: "y" },
			{ stage: "design" },
			{ status: "blocked" },
			{ note: "Bye." },
			{ note: undefined },
		])
			expect(id(o), JSON.stringify(o)).not.toBe(id());
	});

	it("gives two different entries made at the same moment different ids", () => {
		const board = sample();
		const [a] = board.items[0].history;
		board.items[0].history.splice(1, 0, { ...a, note: "Also scoped." });
		const ids = boardEvents(board, { nowMs: NOW }).events.map(
			(e) => e.event_id,
		);
		expect(ids).toHaveLength(7);
		expect(new Set(ids).size).toBe(7);
	});

	it("skips and counts an event holding a secret, never sending it cleaned", () => {
		const board = sample();
		board.items[0].history[1].note = `token ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`;
		const r = boardEvents(board, { nowMs: NOW });
		expect(r.skipped).toBe(1);
		expect(r.events).toHaveLength(5);
		expect(JSON.stringify(r.events)).not.toContain("ghp_");
	});

	it("skips an event that does not fit, such as an unknown stage", () => {
		const board = sample();
		board.items[1].history[0].stage = "shipping";
		const r = boardEvents(board, { nowMs: NOW });
		expect(r.skipped).toBe(1);
		expect(r.events).toHaveLength(5);
	});

	it("refuses something that is not a board", () => {
		expect(() => boardEvents({ nope: 1 }, { nowMs: NOW })).toThrow(/items/);
	});
});

describe("mw-push import", () => {
	let h: ReturnType<typeof tempHome>;

	beforeEach(async () => {
		h = tempHome();
		await initFileKey(testDeps(h.home, undefined));
	});
	afterEach(() => h.cleanup());

	const args = (...extra: string[]) => [
		"import",
		"--file",
		SAMPLE,
		"--key-id",
		"mwk_test",
		...extra,
	];

	it("sends every event, paced, and says what it did on standard error", async () => {
		const net = fakeIngest();
		const d = testDeps(h.home, "http://127.0.0.1:9", {
			fetch: net.fetch,
			now: () => NOW,
		});
		expect(await main(args(), d)).toBe(0);
		expect(net.sent.map((s) => s.body.occurred_at)).toEqual(EXPECTED_TIMES);
		expect(net.sent.every((s) => s.id === s.body.event_id)).toBe(true);
		expect(d.sleeps.filter((ms) => ms === IMPORT_PACE_MS)).toHaveLength(5);
		expect(d.stdout).toEqual([]);
		expect(d.stderr.at(-1)).toBe(
			"Imported: 6 sent, 0 already known, 0 skipped.",
		);
	});

	it("a second run sends nothing new", async () => {
		const net = fakeIngest();
		const d = () =>
			testDeps(h.home, "http://127.0.0.1:9", {
				fetch: net.fetch,
				now: () => NOW,
			});
		await main(args(), d());
		const first = net.sent.map((s) => s.id);
		const again = d();
		expect(await main(args(), again)).toBe(0);
		expect(net.sent.map((s) => s.id)).toEqual(first);
		expect(again.stderr.at(-1)).toBe(
			"Imported: 0 sent, 6 already known, 0 skipped.",
		);
	});

	it("sends the same ids from another computer, so the server can drop repeats", async () => {
		const one = fakeIngest();
		await main(
			args(),
			testDeps(h.home, "http://127.0.0.1:9", {
				fetch: one.fetch,
				now: () => NOW,
			}),
		);
		const other = tempHome();
		try {
			await initFileKey(testDeps(other.home, undefined));
			const two = fakeIngest();
			await main(
				args(),
				testDeps(other.home, "http://127.0.0.1:9", {
					fetch: two.fetch,
					now: () => NOW,
				}),
			);
			expect(two.sent.map((s) => s.id)).toEqual(one.sent.map((s) => s.id));
		} finally {
			other.cleanup();
		}
	});

	it("remembers refused events: a later run neither sends them again nor calls it success", async () => {
		const refuseFirst = new Set<string>();
		const sent: string[] = [];
		const fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
			const id =
				((init?.headers ?? {}) as Record<string, string>)[
					"Musterward-Event-Id"
				] ?? "";
			sent.push(id);
			if (refuseFirst.size === 0) refuseFirst.add(id);
			return new Response(null, { status: refuseFirst.has(id) ? 422 : 202 });
		}) as typeof globalThis.fetch;
		const d = () =>
			testDeps(h.home, "http://127.0.0.1:9", { fetch, now: () => NOW });
		const one = d();
		expect(await main(args(), one)).toBe(1);
		expect(one.stderr.at(-1)).toBe(
			"Imported: 5 sent, 0 already known, 0 skipped; 1 refused by Musterward (see mw-push spool).",
		);
		const two = d();
		expect(await main(args(), two)).toBe(1);
		expect(sent).toHaveLength(6);
		expect(two.stderr.at(-1)).toBe(
			"Imported: 0 sent, 5 already known, 0 skipped; 1 refused by Musterward (see mw-push spool).",
		);
	});

	it("exits non-zero when an event was skipped", async () => {
		const board = sample();
		board.items[1].history[0].stage = "shipping";
		const file = join(h.home, "board.json");
		writeFileSync(file, JSON.stringify(board));
		const net = fakeIngest();
		const d = testDeps(h.home, "http://127.0.0.1:9", {
			fetch: net.fetch,
			now: () => NOW,
		});
		expect(
			await main(["import", "--file", file, "--key-id", "mwk_test"], d),
		).toBe(1);
		expect(d.stderr.at(-1)).toBe(
			"Imported: 5 sent, 0 already known, 1 skipped.",
		);
	});

	it("--watch retries waiting events every 60 s, even when the file does not change", async () => {
		let online = false;
		const sent: string[] = [];
		const fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
			if (!online) throw new Error("offline");
			sent.push(
				((init?.headers ?? {}) as Record<string, string>)[
					"Musterward-Event-Id"
				] ?? "",
			);
			return new Response(null, { status: 202 });
		}) as typeof globalThis.fetch;
		let stop: (() => void) | null = null;
		let polls = 0;
		const stderr: string[] = [];
		const watching = () => stderr.some((l) => l.startsWith("Watching"));
		const d = testDeps(h.home, "http://127.0.0.1:9", {
			err: (l: string) => stderr.push(l),
			fetch,
			now: () => NOW,
			onStop: (fn) => {
				stop = fn;
				return () => {};
			},
			sleep: async (ms: number) => {
				// Only the watch loop's polls count, not the first pass's retries.
				if (ms !== 5_000 || !watching()) return;
				polls++;
				online = true;
				// The retry comes after twelve polls (60 s), not before.
				if (polls === 12) expect(sent).toHaveLength(0);
				if (polls === 13) {
					expect(sent).toHaveLength(6);
					stop?.();
				}
			},
		});
		expect(await main([...args(), "--watch"], d)).toBe(0);
		expect(sent).toHaveLength(6);
	});

	it("stops when Musterward cannot be reached, keeping the rest for a later run", async () => {
		const fetch = (async () => {
			throw new Error("offline");
		}) as typeof globalThis.fetch;
		const d = testDeps(h.home, "http://127.0.0.1:9", { fetch, now: () => NOW });
		expect(await main(args(), d)).toBe(1);
		expect(d.stderr.at(-1)).toBe(
			"Imported: 0 sent, 0 already known, 0 skipped; 6 waiting. Run the import again later.",
		);
	});

	it("needs a file, and refuses one that is not a board", async () => {
		const d = testDeps(h.home, "http://127.0.0.1:9");
		expect(await main(["import", "--key-id", "mwk_test"], d)).toBe(2);
		const bad = join(h.home, "bad.json");
		writeFileSync(bad, "not json");
		const e = testDeps(h.home, "http://127.0.0.1:9");
		expect(
			await main(["import", "--file", bad, "--key-id", "mwk_test"], e),
		).toBe(2);
		expect(e.stderr.join("\n")).toMatch(/not a Musterward work file/);
	});

	it("--watch sends an entry added later, then stops cleanly on a signal", async () => {
		const file = join(h.home, "board.json");
		writeFileSync(file, readFileSync(SAMPLE, "utf8"));
		const net = fakeIngest();
		let stop: (() => void) | null = null;
		let polls = 0;
		const d = testDeps(h.home, "http://127.0.0.1:9", {
			fetch: net.fetch,
			now: () => NOW,
			onStop: (fn) => {
				stop = fn;
				return () => {
					stop = null;
				};
			},
			sleep: async (ms: number) => {
				if (ms !== 5_000) return;
				polls++;
				if (polls === 1) {
					const board = JSON.parse(readFileSync(file, "utf8"));
					board.items[0].history.push({
						at: "2026-11-02T09:00:00Z",
						by: "tester",
						stage: "testing",
						status: "on_track",
						note: "Into testing.",
					});
					board.items[0].stage = "testing";
					writeFileSync(file, JSON.stringify(board));
					appendFileSync(file, "\n");
				} else stop?.();
			},
		});
		expect(
			await main(
				["import", "--file", file, "--key-id", "mwk_test", "--watch"],
				d,
			),
		).toBe(0);
		expect(net.sent).toHaveLength(7);
		expect(net.sent.at(-1)?.body).toMatchObject({
			occurred_at: "2026-11-02T09:00:00.000Z",
			data: { stage: "testing", note: "Into testing." },
		});
		expect(stop).toBeNull();
		expect(d.stderr.at(-1)).toBe("Stopped watching.");
	});
});

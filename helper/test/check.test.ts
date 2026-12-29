import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/index.ts";
import {
	deadOrigin,
	mode,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
	verifyRequest,
} from "./helpers.ts";
import { initFileKey } from "./sign.test.ts";

/**
 * mw-push check: asks Musterward whether the agent on this key should run
 * or pause the workstream. Exit 0 runs, exit 2 pauses with the reason on
 * standard error; an answer is kept for 30 seconds; anything that is not a
 * clear answer lets the agent carry on.
 */

let home: { home: string; cleanup: () => void };
let stub: Stub;
let pub: string;
let clock: number;

beforeEach(async () => {
	home = tempHome();
	const setup = testDeps(home.home, undefined);
	pub = await initFileKey(setup);
	stub = await startStub();
	clock = 1_800_000_000_000;
});
afterEach(async () => {
	await stub.close();
	home.cleanup();
});

const deps = (over: Partial<TestDeps> = {}): TestDeps =>
	testDeps(home.home, stub.origin, {
		env: { MW_INGEST_ORIGIN: stub.origin, MW_KEY_ID: "mwk_check" },
		now: () => clock,
		...over,
	});

const answer = (body: unknown, status = 200) =>
	stub.respond(() => ({ status, body: JSON.stringify(body) }));

describe("mw-push check", () => {
	it("asks once with a signed GET for the workstream, and exits 0 to run", async () => {
		answer({ directive: "run", rank: 1, reason: null });
		const d = deps();
		const code = await main(["check", "--workstream", "checkout-flow"], d);
		expect(code).toBe(0);
		expect(d.stdout).toEqual([]);
		expect(stub.requests).toHaveLength(1);
		const r = stub.requests[0];
		expect(r?.method).toBe("GET");
		expect(r?.path).toBe("/v1/directive?workstream=checkout-flow");
		expect(r?.body).toBe("");
		// Signed over request id, time, then "GET <path and query>".
		const sig = r?.headers["musterward-signature"] ?? "";
		expect(
			verifyRequest({
				keyId: r?.headers["musterward-key"] ?? "",
				timestamp: r?.headers["musterward-timestamp"] ?? "",
				signature: sig.slice(4),
				eventId: r?.headers["musterward-event-id"] ?? "",
				rawBody: `GET ${r?.path}`,
				publicKeyB64: pub,
				nowMs: clock,
			}),
		).toEqual({ ok: true });
		expect(r?.headers["musterward-key"]).toBe("mwk_check");
	});

	it("exits 2 to pause, with the owner's words and the reason on standard error only", async () => {
		answer({
			directive: "pause",
			rank: 4,
			reason:
				"Paused: a higher-priority item took this agent's place on another computer",
		});
		const d = deps();
		const code = await main(["check", "--workstream", "checkout-flow"], d);
		expect(code).toBe(2);
		expect(d.stdout).toEqual([]);
		expect(d.stderr[0]).toBe("Paused by owner priority, stop and wait.");
		expect(d.stderr.join("\n")).toContain(
			"Paused: a higher-priority item took this agent's place on another computer",
		);
		expect(d.stderr.join("\n")).toContain("#4");
	});

	it("keeps a pause for 15 seconds and a run for 60, then asks again", async () => {
		answer({ directive: "pause", rank: 2, reason: "Paused: busy" });
		expect(await main(["check", "--workstream", "a"], deps())).toBe(2);
		clock += 14_000;
		answer({ directive: "run", rank: 1, reason: null });
		// Still the cached pause: no second request.
		expect(await main(["check", "--workstream", "a"], deps())).toBe(2);
		expect(stub.requests).toHaveLength(1);
		// A pause is asked about again soon, so the agent resumes promptly.
		clock += 2_000;
		expect(await main(["check", "--workstream", "a"], deps())).toBe(0);
		expect(stub.requests).toHaveLength(2);
		// A run is kept for a minute.
		answer({ directive: "pause", rank: 3, reason: "Paused: busy" });
		clock += 59_000;
		expect(await main(["check", "--workstream", "a"], deps())).toBe(0);
		expect(stub.requests).toHaveLength(2);
		clock += 2_000;
		expect(await main(["check", "--workstream", "a"], deps())).toBe(2);
		expect(stub.requests).toHaveLength(3);
		// The cache is private, per workstream.
		const dir = join(home.home, ".musterward", "cache");
		expect(mode(dir)).toBe(0o700);
		for (const f of readdirSync(dir)) expect(mode(join(dir, f))).toBe(0o600);
		answer({ directive: "run", rank: 1, reason: null });
		expect(await main(["check", "--workstream", "b"], deps())).toBe(0);
		expect(stub.requests).toHaveLength(4);
	});

	it("carries on when Musterward cannot answer clearly, and says so on standard error", async () => {
		for (const [status, body] of [
			[404, { error: "not_found" }],
			[401, { error: "unauthorised" }],
			[429, { error: "rate_limited" }],
			[503, { error: "unavailable" }],
			[200, { directive: "stop" }],
			[302, {}],
		] as const) {
			clock += 60_000;
			answer(body, status);
			const d = deps();
			expect(
				await main(["check", "--workstream", "a"], d),
				String(status),
			).toBe(0);
			expect(d.stdout).toEqual([]);
			expect(d.stderr.join("\n")).toMatch(/carrying on/);
		}
		clock += 60_000;
		const dead = await deadOrigin();
		const d = deps({
			env: { MW_INGEST_ORIGIN: dead, MW_KEY_ID: "mwk_check" },
		});
		expect(await main(["check", "--workstream", "a"], d)).toBe(0);
	});

	it("takes the workstream from MW_WORKSTREAM or the git branch, like send", async () => {
		answer({ directive: "run", rank: 1, reason: null });
		await main(
			["check"],
			deps({
				env: {
					MW_INGEST_ORIGIN: stub.origin,
					MW_KEY_ID: "mwk_check",
					MW_WORKSTREAM: "from-env",
				},
			}),
		);
		clock += 60_000;
		await main(["check"], deps({ gitBranch: async () => "feat/From_Branch" }));
		expect(stub.requests.map((r) => r.path)).toEqual([
			"/v1/directive?workstream=from-env",
			"/v1/directive?workstream=feat-from-branch",
		]);
	});

	it("refuses a bad workstream or option before sending anything (exit 1, not 2)", async () => {
		for (const argv of [
			["check", "--workstream", "Not A Slug"],
			["check", "--status", "done"],
			["check", "--workstream", "a", "--workstream", "b"],
		]) {
			const d = deps();
			expect(await main(argv, d), argv.join(" ")).toBe(1);
		}
		expect(stub.requests).toHaveLength(0);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeConfig } from "../src/config.ts";
import { main } from "../src/index.ts";
import { initKey } from "../src/keys.ts";
import { mergeLine, parseMerges, trainWorkstream } from "../src/merges.ts";
import { listSpool } from "../src/spool.ts";
import {
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";

/**
 * The merge watching commands: `train register` sends one
 * signed train.registered event, as send does; `merges` reads the
 * workspace's unrecorded merges (or those from before watching began) with a signed GET
 * and prints one line each.
 */

let h: { home: string; cleanup: () => void };
let stub: Stub;

beforeEach(async () => {
	h = tempHome();
	const r = await initKey(testDeps(h.home, undefined), "musterward", "file");
	if (!r.ok) throw new Error("no key");
	stub = await startStub(r.publicKeyB64);
	writeConfig(h.home, {
		key_id: "mwk_live",
		label: "musterward",
		ingest_origin: stub.origin,
	});
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

const deps = (over: Partial<TestDeps> = {}): TestDeps =>
	testDeps(h.home, undefined, {
		timeZone: "UTC",
		gitRemote: async () => "github.com/acme/web-app",
		...over,
	});

const HEAD = "0123456789abcdef0123456789abcdef01234567";

describe("mw-push train register", () => {
	it("sends one signed train.registered event for the current repository", async () => {
		const d = deps();
		const code = await main(
			[
				"train",
				"register",
				"--train",
				"train/spring-sale",
				"--head",
				HEAD.toUpperCase(),
				"--pr",
				"41",
				"--tool",
				"gate",
			],
			d,
		);
		expect(code, d.stderr.join("\n")).toBe(0);
		expect(stub.requests).toHaveLength(1);
		const r = stub.requests[0];
		expect(r?.method).toBe("POST");
		expect(r?.path).toBe("/v1/events");
		expect(r?.verified?.ok).toBe(true);
		expect(r?.json).toMatchObject({
			kind: "train.registered",
			workstream: "train-train-spring-sale",
			repository: "github.com/acme/web-app",
			source: { tool: "gate", session: "" },
			data: {
				train: "train/spring-sale",
				pr: 41,
				head_sha: HEAD,
			},
		});
		expect(listSpool(d)).toEqual([]);
	});

	it("refuses a short commit, a bad pull request and a missing repository, sending nothing", async () => {
		for (const args of [
			["--train", "t1", "--head", "abc1234", "--pr", "1"],
			["--train", "t1", "--head", HEAD],
			["--train", "t1", "--head", HEAD, "--pr", "0"],
			["--train", "t1", "--head", HEAD, "--pr", "1", "--tool", "browser"],
			["--head", HEAD, "--pr", "1"],
		]) {
			const d = deps();
			expect(await main(["train", "register", ...args], d)).toBe(1);
		}
		const d = deps({ gitRemote: async () => null });
		expect(
			await main(
				["train", "register", "--train", "t1", "--head", HEAD, "--pr", "1"],
				d,
			),
		).toBe(1);
		expect(d.stderr.join("\n")).toContain("No repository");
		expect(stub.requests).toHaveLength(0);
	});

	it("names the train's workstream as a slug", () => {
		expect(trainWorkstream("train/spring Big_One")).toBe(
			"train-train-spring-big-one",
		);
		expect(trainWorkstream("___")).toBe("train-x");
		expect(trainWorkstream("a".repeat(100))).toHaveLength(63);
	});
});

const MERGE = {
	repository: "github.com/acme-labs/shop-web",
	sha: "f".repeat(40),
	pr: 126,
	pushed_at: "2026-12-22T23:10:00.000Z",
	pusher: "merge-bot",
	verdict: "unrecorded",
	matched_by: null,
	alerted_at: "2026-12-22T23:21:00.000Z",
};

describe("mw-push merges", () => {
	it("reads the unrecorded merges with a signed GET and prints one line each", async () => {
		stub.respond(() => ({
			status: 200,
			body: JSON.stringify({ merges: [MERGE] }),
		}));
		const d = deps();
		expect(await main(["merges", "--unrecorded"], d)).toBe(0);
		expect(stub.requests[0]?.method).toBe("GET");
		expect(stub.requests[0]?.path).toBe("/v1/merges/unrecorded");
		expect(stub.requests[0]?.headers["musterward-key"]).toBe("mwk_live");
		expect(d.stdout[0]).toBe(
			"1 unrecorded merge (no train record, no landing on record):",
		);
		expect(d.stdout[1]).toMatch(
			/^ {2}acme-labs\/shop-web #126 fffffff merged .*23:10 UTC time by merge-bot: unrecorded$/,
		);
	});

	it("reads the merges from before watching began, and says when there is nothing", async () => {
		stub.respond(() => ({ status: 200, body: '{"merges":[]}' }));
		const d = deps();
		expect(await main(["merges", "--before-cutover"], d)).toBe(0);
		expect(stub.requests[0]?.path).toBe("/v1/merges/before-cutover");
		expect(d.stdout).toEqual([
			"No merges from before merge watching was switched on.",
		]);
	});

	it("says when merge watching is off, and refuses both views at once", async () => {
		stub.respond(() => ({ status: 404, body: '{"error":"not_found"}' }));
		const d = deps();
		expect(await main(["merges"], d)).toBe(1);
		expect(d.stderr.join("\n")).toContain("merge watching is off");
		const both = deps();
		expect(
			await main(["merges", "--unrecorded", "--before-cutover"], both),
		).toBe(1);
	});

	it("keeps only rows of the expected shape, and prints JSON when asked", async () => {
		expect(
			parseMerges(
				JSON.stringify({
					merges: [
						MERGE,
						{ ...MERGE, sha: "nope" },
						{ ...MERGE, repository: "../etc" },
						{ ...MERGE, verdict: "maybe" },
						{ ...MERGE, pusher: "\u001b[31m" },
					],
				}),
			),
		).toEqual([MERGE, { ...MERGE, pusher: null }]);
		expect(parseMerges("not json")).toBeNull();
		expect(
			mergeLine(
				{
					...MERGE,
					pr: null,
					pusher: null,
					verdict: "recorded",
					matched_by: "gate_landing",
				},
				Date.parse("2026-12-22T23:30:00.000Z"),
				"UTC",
			),
		).toBe(
			"acme-labs/shop-web no pull request fffffff merged 23:10 UTC time: recorded (landing gate)",
		);
		stub.respond(() => ({
			status: 200,
			body: JSON.stringify({ merges: [MERGE] }),
		}));
		const d = deps();
		expect(await main(["merges", "--json"], d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			view: "unrecorded",
			merges: [MERGE],
		});
	});
});

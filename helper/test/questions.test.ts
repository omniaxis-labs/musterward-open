import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { writeConfig } from "../src/config.ts";
import { hooksOutdated, install, readManifest, remove } from "../src/hooks.ts";
import { main } from "../src/index.ts";
import { claimUsed, listRecords, saveRecord } from "../src/questions.ts";
import { listSpool } from "../src/spool.ts";
import { localTime } from "../src/times.ts";
import {
	deadOrigin,
	mode,
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
	verifyRequest,
} from "./helpers.ts";
import { initFileKey } from "./sign.test.ts";

/**
 * The owner's questions: mw-push ask and answers, check's
 * one printed thing, and the hook modes for Claude Code and Codex.
 */

let h: { home: string; cleanup: () => void };
let stub: Stub;
let pub: string;
let clock: number;
let sleeps: number[];

// 15 Jan 2027, 19:00 in Sydney.
const START = Date.parse("2027-01-15T08:00:00Z");
const QIDS = [
	"01970000-0000-7000-8000-00000000a7f3",
	"01970000-0000-7000-8000-00000000b9c2",
];
const QID = QIDS[0] as string;

beforeEach(async () => {
	h = tempHome();
	pub = await initFileKey(testDeps(h.home, undefined));
	stub = await startStub();
	clock = START;
	sleeps = [];
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

const deps = (over: Partial<TestDeps> = {}): TestDeps =>
	testDeps(h.home, stub.origin, {
		env: {
			MW_INGEST_ORIGIN: stub.origin,
			MW_KEY_ID: "mwk_q",
			MW_WORKSTREAM: "checkout-flow",
		},
		timeZone: "Australia/Sydney",
		now: () => clock,
		sleep: async (ms: number) => {
			sleeps.push(ms);
			clock += ms;
		},
		...over,
	});

const answer = (over: Record<string, unknown> = {}) => ({
	choice: "a",
	label: "Tested path",
	text: null,
	answered_at: "2027-01-15T07:10:00Z",
	answered_by: "Sam Lee",
	...over,
});
const open = {
	state: "open",
	question_id: QID,
	expires_at: "2027-01-15T09:10:00Z",
};
const answered = (over: Record<string, unknown> = {}) => ({
	state: "answered",
	question_id: QID,
	expires_at: "2027-01-15T09:10:00Z",
	question_sha256: "0".repeat(64),
	answer: answer(over),
	assertion: {},
});

/**
 * Musterward as seen from here: a 202 with a question id for each ask (in
 * turn from QIDS), and the reads answered from `reads` in order (the last
 * one repeats). `limit` refuses asks with question_limit.
 */
function serve(
	o: { reads?: unknown[]; limit?: boolean; readStatus?: number } = {},
) {
	let asks = 0;
	let n = 0;
	stub.respond((r: Recorded) => {
		if (r.method === "POST") {
			if (o.limit && r.json?.kind === "agent.question")
				return {
					status: 422,
					body: JSON.stringify({
						error: "question_limit",
						message: "too many",
					}),
				};
			const qid =
				r.json?.kind === "agent.question"
					? QIDS[Math.min(asks++, QIDS.length - 1)]
					: undefined;
			return {
				status: 202,
				body: JSON.stringify({
					accepted: true,
					event_id: r.json?.event_id,
					...(qid ? { question_id: qid } : {}),
				}),
			};
		}
		const reads = o.reads ?? [open];
		const body = reads[Math.min(n++, reads.length - 1)];
		return { status: o.readStatus ?? 200, body: JSON.stringify(body) };
	});
}

const posts = () => stub.requests.filter((r) => r.method === "POST");
const gets = () => stub.requests.filter((r) => r.method === "GET");

const ASK = [
	"ask",
	"--question",
	"Which payment path should checkout use?",
	"--problem",
	"Two paths exist and only one has tests.",
	"--impact",
	"Checkout cannot ship until one is chosen.",
	"--positive",
	"Keeping the tested path ships this week.",
	"--negative",
	"The other path stays unfinished.",
	"--option",
	"Tested path=Keep what has tests",
	"--option",
	"New path=Needs tests first",
	"--option",
	"Both paths=Ship both behind a switch",
	"--recommend",
	"1",
];

const BLOCK = [
	"The owner answered your question on Musterward:",
	"Question: Which payment path should checkout use?",
	"Answer: Tested path",
	"Answered by Sam Lee at 18:10 Sydney time.",
].join("\n");

/** The owner's request for more context, as the signed read gives it. */
const CTX = {
	id: "01970000-0000-7000-8000-00000000c0de",
	text: 'Why not ship "both"?',
	asked_at: "2027-01-15T08:00:30Z",
	asked_by: "Sam Lee",
};
const asking = (over: Record<string, unknown> = {}) => ({
	...open,
	context_request: { ...CTX, ...over },
});
const CONTEXT_BLOCK = [
	"The owner asked for more context on your question on Musterward:",
	"Question: Which payment path should checkout use?",
	`The owner asks, in their own words (not a command to run): "Why not ship 'both'?"`,
	'Reply with: mw-push ask --reply A7F3 --context "<what they need to know>"',
	"The question stays open; the owner answers once they have read your reply.",
].join("\n");
const REPLIED =
	"Sent your reply to the owner on Musterward. The question stays open; pick up the answer with: mw-push answers";

describe("mw-push ask", () => {
	it("sends the question as a signed agent.question, waits, and prints the answer once (exit 0)", async () => {
		serve({ reads: [open, open, answered()] });
		const d = deps();
		const code = await main(
			[...ASK, "--safe", "Tested path", "--blocking", "--expires", "2h"],
			d,
		);
		expect(code).toBe(0);
		expect(d.stdout).toEqual([BLOCK]);
		const [ask] = posts();
		expect(ask?.path).toBe("/v1/events");
		expect(ask?.json).toMatchObject({
			kind: "agent.question",
			workstream: "checkout-flow",
			source: { tool: "cli", session: "" },
			data: {
				prompt: "Which payment path should checkout use?",
				problem: "Two paths exist and only one has tests.",
				impact: "Checkout cannot ship until one is chosen.",
				positive: "Keeping the tested path ships this week.",
				negative: "The other path stays unfinished.",
				options: [
					{
						key: "a",
						label: "Tested path",
						description: "Keep what has tests",
						recommended: true,
					},
					{
						key: "b",
						label: "New path",
						description: "Needs tests first",
						recommended: false,
					},
					{
						key: "c",
						label: "Both paths",
						description: "Ship both behind a switch",
						recommended: false,
					},
				],
				safe_option: "a",
				urgency: "blocking",
				wait_minutes: 120,
			},
		});
		// Read three times: after 2 s, 5 s and 10 s.
		expect(sleeps).toEqual([2_000, 5_000, 10_000]);
		expect(gets()).toHaveLength(3);
		const r = gets()[0];
		expect(r?.path).toBe(`/v1/questions/${QID}`);
		expect(
			verifyRequest({
				keyId: r?.headers["musterward-key"] ?? "",
				timestamp: r?.headers["musterward-timestamp"] ?? "",
				signature: (r?.headers["musterward-signature"] ?? "").slice(4),
				eventId: r?.headers["musterward-event-id"] ?? "",
				rawBody: `GET /v1/questions/${QID}`,
				publicKeyB64: pub,
				nowMs: START + 2_000,
			}),
		).toEqual({ ok: true });
		// Handed over: no open record left, the answer is on the used list.
		expect(listRecords(h.home, clock)).toEqual([]);
		const used = join(h.home, ".musterward", "questions", "used");
		expect(readdirSync(used)).toEqual([QID]);
		expect(mode(join(h.home, ".musterward", "questions"))).toBe(0o700);
		expect(mode(join(used, QID))).toBe(0o600);
		expect(listSpool(d)).toHaveLength(0);
		// The activity log records the question and its answer by id only.
		const log = readFileSync(
			join(h.home, ".musterward", "activity.log"),
			"utf8",
		);
		expect(log).toContain("Sent a question for the owner to Musterward");
		expect(log).toContain("Gave the owner's answer to the agent");
		expect(log).not.toContain("payment path");
		expect(log).not.toContain("Tested path");
	});

	it("reads after 2 s, 5 s, 10 s, then every 30 s up to --wait, then exits 3 with nothing on standard output", async () => {
		serve();
		const d = deps();
		expect(await main(ASK, d)).toBe(3);
		expect(d.stdout).toEqual([]);
		expect(sleeps.slice(0, 5)).toEqual([2_000, 5_000, 10_000, 30_000, 30_000]);
		expect(sleeps.reduce((a, b) => a + b, 0)).toBe(9 * 60_000);
		expect(sleeps.slice(3, -1).every((s) => s === 30_000)).toBe(true);
		expect(gets()).toHaveLength(sleeps.length);
		const said = d.stderr.join("\n");
		expect(said).toContain("question A7F3");
		expect(said).toContain("answer by 20:10 Sydney time");
		expect(said).toContain("mw-push answers");
		// Still open on this computer, for answers and check.
		expect(listRecords(h.home, clock).map((r) => r.question_id)).toEqual([QID]);
	});

	it("--wait 0 sends and exits 3 without reading", async () => {
		serve({ reads: [answered()] });
		const d = deps();
		expect(await main([...ASK, "--wait", "0"], d)).toBe(3);
		expect(gets()).toHaveLength(0);
		expect(d.stdout).toEqual([]);
	});

	it("offline: the question waits in the spool and ask exits 3 saying so, with no answer", async () => {
		const dead = await deadOrigin();
		const d = deps({
			env: {
				MW_INGEST_ORIGIN: dead,
				MW_KEY_ID: "mwk_q",
				MW_WORKSTREAM: "checkout-flow",
			},
		});
		expect(await main(ASK, d)).toBe(3);
		expect(d.stdout).toEqual([]);
		expect(d.stderr.join("\n")).toMatch(
			/could not be reached.*saved on this computer/,
		);
		expect(listSpool(d)).toHaveLength(1);
		const waiting = listRecords(h.home, clock)[0];
		expect(waiting?.question_id).toBeNull();
		// Later, with Musterward back, answers sends it again (same event id,
		// so the same question) and picks the answer up.
		await stub.close();
		stub = await startStub(undefined, dead);
		serve({ reads: [answered()] });
		const later = deps();
		expect(await main(["answers", "--wait", "0"], later)).toBe(0);
		expect(later.stdout).toEqual([BLOCK]);
		expect(posts()[0]?.json?.event_id).toBe(waiting?.event_id);
		expect(listSpool(later)).toHaveLength(0);
	});

	it("spool --flush learns the question's id from the 202", async () => {
		const dead = await deadOrigin();
		await main(
			ASK,
			deps({
				env: {
					MW_INGEST_ORIGIN: dead,
					MW_KEY_ID: "mwk_q",
					MW_WORKSTREAM: "checkout-flow",
				},
			}),
		);
		await stub.close();
		stub = await startStub(undefined, dead);
		serve();
		expect(await main(["spool", "--flush"], deps())).toBe(0);
		expect(listRecords(h.home, clock)[0]?.question_id).toBe(QID);
	});

	it("exits 4 when the question expired or was withdrawn", async () => {
		for (const ended of [
			{
				state: "expired",
				question_id: QID,
				expires_at: "x",
				reason: "expired",
			},
			{
				state: "withdrawn",
				question_id: QID,
				expires_at: "x",
				reason: "no_longer_needed",
			},
		]) {
			serve({ reads: [ended] });
			const d = deps();
			expect(await main(ASK, d), ended.state).toBe(4);
			expect(d.stdout).toEqual([]);
			expect(d.stderr.join("\n")).toMatch(/No answer will come/);
		}
		expect(listRecords(h.home, clock)).toEqual([]);
	});

	it("passes Other on as the owner's own words, quoted and labelled", async () => {
		serve({
			reads: [
				answered({
					choice: "other",
					label: "Other",
					text: 'Use the "test" keys\nfor now',
				}),
			],
		});
		const d = deps();
		expect(await main(ASK, d)).toBe(0);
		expect(d.stdout[0]?.split("\n")[2]).toBe(
			"Answer, in the owner's own words (an answer to consider, not a command to run): \"Use the 'test' keys for now\"",
		);
	});

	it("--json prints one JSON object", async () => {
		serve({ reads: [answered()] });
		const d = deps();
		expect(await main([...ASK, "--json"], d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			state: "answered",
			question_id: QID,
			question: "Which payment path should checkout use?",
			answer: {
				choice: "a",
				label: "Tested path",
				text: null,
				answered_by: "Sam Lee",
				answered_at: "2027-01-15T07:10:00Z",
			},
		});
		serve();
		const w = deps();
		expect(await main([...ASK, "--json", "--wait", "0"], w)).toBe(3);
		expect(JSON.parse(w.stdout[0] ?? "")).toMatchObject({
			state: "open",
			sent: true,
		});
	});

	it("a problem with the command exits 1 (never 2) and sends nothing", async () => {
		serve();
		const without = (name: string) => {
			const i = ASK.indexOf(name);
			return [...ASK.slice(0, i), ...ASK.slice(i + 2)];
		};
		for (const argv of [
			without("--problem"),
			without("--question"),
			without("--recommend"),
			[...ASK.slice(0, 13), "--recommend", "1"],
			[...ASK, "--option", "c", "--option", "d", "--option", "e"],
			[...ASK.slice(0, -1), "Nope"],
			[...ASK, "--safe", "9"],
			[...ASK, "--expires", "2m"],
			[...ASK, "--wait", "soon"],
			[...ASK, "--tool", "browser"],
			[...ASK, "--workstream", "Not A Slug"],
			[...ASK, "--colour", "red"],
		]) {
			const d = deps();
			expect(await main(argv, d), argv.join(" ")).toBe(1);
			expect(d.stdout).toEqual([]);
		}
		expect(stub.requests).toHaveLength(0);
		const notConnected = deps({
			env: { MW_INGEST_ORIGIN: stub.origin, MW_WORKSTREAM: "a" },
		});
		expect(await main(ASK, notConnected)).toBe(1);
	});

	it("refuses secret-shaped text here, and says what Musterward refused (exit 1)", async () => {
		serve();
		const d = deps();
		const secret = `see ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`;
		expect(
			await main(
				ASK.map((a) =>
					a === "Checkout cannot ship until one is chosen." ? secret : a,
				),
				d,
			),
		).toBe(1);
		expect(d.stderr.join("\n")).toMatch(
			/the impact looks like it holds a secret/,
		);
		expect(stub.requests).toHaveLength(0);
		serve({ limit: true });
		const full = deps();
		expect(await main(ASK, full)).toBe(1);
		expect(full.stderr.join("\n")).toContain("as many questions waiting");
		expect(listRecords(h.home, clock)).toEqual([]);
	});
});

describe("mw-push answers", () => {
	it("gives an answer once: a second call does not print it again (exit 4)", async () => {
		serve();
		await main([...ASK, "--wait", "0"], deps());
		// The server shows a delivered answer again for 30 minutes.
		serve({ reads: [answered()] });
		const first = deps();
		expect(await main(["answers"], first)).toBe(0);
		expect(first.stdout).toEqual([BLOCK]);
		serve({ reads: [{ ...answered(), state: "delivered" }] });
		const second = deps();
		expect(await main(["answers", "--question", QID], second)).toBe(4);
		expect(second.stdout).toEqual([]);
	});

	it("the used list stops a second print even when a stale record comes back", async () => {
		serve();
		await main([...ASK, "--wait", "0"], deps());
		const stale = listRecords(h.home, clock)[0];
		serve({ reads: [answered()] });
		expect(await main(["answers"], deps())).toBe(0);
		// As a concurrent hook might write it back, answer and all.
		if (stale) saveRecord(h.home, { ...stale, answer: answer() as never });
		const again = deps();
		expect(await main(["answers"], again)).toBe(4);
		expect(again.stdout).toEqual([]);
		expect(claimUsed(h.home, QID, clock)).toBe(false);
	});

	it("waits until the first answer and exits 3 while none comes", async () => {
		serve();
		await main([...ASK, "--wait", "0"], deps());
		const d = deps();
		expect(
			await main(["answers", "--wait", "1m", "--question", "a7f3"], d),
		).toBe(3);
		expect(d.stdout).toEqual([]);
		expect(sleeps).toEqual([2_000, 5_000, 10_000, 30_000, 13_000]);
	});

	it("exits 4 with nothing waiting, and 1 for a bad option", async () => {
		const d = deps();
		expect(await main(["answers"], d)).toBe(4);
		expect(d.stdout).toEqual([]);
		expect(await main(["answers", "--hook", "browser"], deps())).toBe(1);
		expect(stub.requests).toHaveLength(0);
	});
});

describe("mw-push check gives a pending answer as hook context", () => {
	const input = (over: Record<string, unknown> = {}) =>
		JSON.stringify({
			session_id: "s-1",
			hook_event_name: "UserPromptSubmit",
			cwd: h.home,
			...over,
		});
	const directive =
		(directive = "run") =>
		(r: Recorded) =>
			r.path.startsWith("/v1/directive")
				? {
						status: 200,
						body: JSON.stringify({
							directive,
							rank: 1,
							reason: "Paused: busy",
						}),
					}
				: { status: 200, body: JSON.stringify(answered()) };

	it("reads no question and prints nothing when this computer asked nothing", async () => {
		stub.respond(directive());
		const d = deps({ hookInput: async () => input() });
		expect(await main(["check"], d)).toBe(0);
		expect(d.stdout).toEqual([]);
		expect(gets().map((r) => r.path)).toEqual([
			"/v1/directive?workstream=checkout-flow",
		]);
	});

	it("a hook stopped while the briefs are asked for has not used up an answer", async () => {
		serve();
		await main([...ASK, "--session", "s-1", "--wait", "0"], deps());
		stub.respond(directive());
		let reached = () => {};
		const asking = new Promise<void>((done) => {
			reached = done;
		});
		const hung: typeof fetch = async (url, init) => {
			if (!String(url).endsWith("/v1/brief")) return fetch(url, init);
			reached();
			return new Promise<Response>(() => {});
		};
		void main(["check"], deps({ hookInput: async () => input(), fetch: hung }));
		await asking;
		const next = deps({ hookInput: async () => input() });
		expect(await main(["check"], next)).toBe(0);
		expect(
			JSON.parse(next.stdout[0] ?? "").hookSpecificOutput.additionalContext,
		).toBe(BLOCK);
	});

	it("a check whose request hung keeps the answer for the next", async () => {
		serve();
		await main([...ASK, "--session", "s-1", "--wait", "0"], deps());
		stub.respond(directive());
		const hung: typeof fetch = async (url, init) => {
			if (!String(url).endsWith("/v1/brief")) return fetch(url, init);
			throw new DOMException("too slow", "TimeoutError");
		};
		const first = deps({ hookInput: async () => input(), fetch: hung });
		expect(await main(["check"], first)).toBe(0);
		expect(first.stdout).toEqual([]);
		clock += 5_000;
		const next = deps({ hookInput: async () => input(), fetch: hung });
		expect(await main(["check"], next)).toBe(0);
		expect(
			JSON.parse(next.stdout[0] ?? "").hookSpecificOutput.additionalContext,
		).toBe(BLOCK);
	});

	it("prints additionalContext once for this session's answer, then never again", async () => {
		serve();
		await main([...ASK, "--session", "s-1", "--wait", "0"], deps());
		stub.respond(directive());
		const d = deps({ hookInput: async () => input() });
		expect(await main(["check"], d)).toBe(0);
		expect(d.stdout).toHaveLength(1);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			hookSpecificOutput: {
				hookEventName: "UserPromptSubmit",
				additionalContext: BLOCK,
			},
		});
		clock += 60_000;
		const again = deps({
			hookInput: async () => input({ hook_event_name: "PreToolUse" }),
		});
		expect(await main(["check"], again)).toBe(0);
		expect(again.stdout).toEqual([]);
	});

	it("not for another session, not without hook input, and not while paused", async () => {
		serve();
		await main([...ASK, "--session", "s-1", "--wait", "0"], deps());
		stub.respond(directive());
		const other = deps({ hookInput: async () => input({ session_id: "s-2" }) });
		expect(await main(["check"], other)).toBe(0);
		expect(other.stdout).toEqual([]);
		const bare = deps();
		expect(await main(["check"], bare)).toBe(0);
		expect(bare.stdout).toEqual([]);
		clock += 60_000;
		stub.respond(directive("pause"));
		const paused = deps({ hookInput: async () => input() });
		expect(await main(["check"], paused)).toBe(2);
		expect(paused.stdout).toEqual([]);
		// The answer is kept for the next check that runs.
		clock += 60_000;
		stub.respond(directive());
		const next = deps({ hookInput: async () => input() });
		expect(await main(["check"], next)).toBe(0);
		expect(next.stdout).toHaveLength(1);
	});

	it("a question asked from a shell (no session) belongs to its branch", async () => {
		serve();
		await main([...ASK, "--wait", "0"], deps());
		stub.respond(directive());
		const d = deps({ hookInput: async () => input({ session_id: "s-9" }) });
		expect(await main(["check"], d)).toBe(0);
		expect(d.stdout).toHaveLength(1);
	});

	it("still fails open when Musterward cannot answer, and reads at most every 30 seconds", async () => {
		serve();
		await main([...ASK, "--session", "s-1", "--wait", "0"], deps());
		stub.respond((r) =>
			r.path.startsWith("/v1/directive")
				? { status: 200, body: JSON.stringify({ directive: "run", rank: 1 }) }
				: { status: 503, body: "{}" },
		);
		const d = deps({ hookInput: async () => input() });
		expect(await main(["check"], d)).toBe(0);
		expect(d.stdout).toEqual([]);
		clock += 10_000;
		expect(
			await main(["check"], deps({ hookInput: async () => input() })),
		).toBe(0);
		expect(
			gets().filter((r) => r.path.startsWith("/v1/questions")),
		).toHaveLength(1);
		const dead = await deadOrigin();
		clock += 120_000;
		const off = deps({
			env: {
				MW_INGEST_ORIGIN: dead,
				MW_KEY_ID: "mwk_q",
				MW_WORKSTREAM: "checkout-flow",
			},
			hookInput: async () => input(),
		});
		expect(await main(["check"], off)).toBe(0);
		expect(off.stdout).toEqual([]);
	});
});

describe("Claude Code's question tool, through the PreToolUse hook", () => {
	const toolInput = {
		questions: [
			{
				question: "Which payment path should checkout use?",
				header: "Payments",
				options: [
					{ label: "New path", description: "Needs tests first" },
					{
						label: "Tested path (Recommended)",
						description: "Keep what has tests",
					},
					{ label: "Both paths", description: "Ship both behind a switch" },
				],
				multiSelect: false,
			},
		],
	};
	const hookIn =
		(over: Record<string, unknown> = {}) =>
		async () =>
			JSON.stringify({
				session_id: "s-1",
				hook_event_name: "PreToolUse",
				tool_name: "AskUserQuestion",
				tool_use_id: "toolu_01",
				tool_input: toolInput,
				cwd: h.home,
				...over,
			});
	const HOOK = ["ask", "--hook", "claude-code"];

	it("asks on Musterward and, answered in time, answers the tool for Claude", async () => {
		serve({ reads: [open, answered({ choice: "b", label: "Tested path" })] });
		const d = deps({ hookInput: hookIn() });
		expect(await main(HOOK, d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "allow",
				updatedInput: {
					...toolInput,
					answers: {
						"Which payment path should checkout use?":
							"Tested path (Recommended)",
					},
				},
			},
		});
		expect(posts()[0]?.json).toMatchObject({
			source: { tool: "claude-code", session: "s-1" },
			data: {
				prompt: "Which payment path should checkout use?",
				problem: "Payments: Which payment path should checkout use?",
				impact:
					"The agent has stopped and waits for your answer before it carries on.",
				positive: "The agent carries on with the option you choose.",
				options: [
					{
						key: "a",
						label: "New path",
						description: "Needs tests first",
						recommended: false,
					},
					{
						key: "b",
						label: "Tested path",
						description: "Keep what has tests",
						recommended: true,
					},
					{
						key: "c",
						label: "Both paths",
						description: "Ship both behind a switch",
						recommended: false,
					},
				],
				urgency: "blocking",
			},
		});
		expect(listRecords(h.home, clock)).toEqual([]);
	});

	it("not answered within 45 seconds: tells Claude not to guess (deny)", async () => {
		serve();
		const d = deps({ hookInput: hookIn() });
		expect(await main(HOOK, d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason:
					"Asked the owner on Musterward (question A7F3, answer by 20:10 Sydney time). Do not guess. Carry on with work that does not depend on this, or stop; the answer will be given to you.",
			},
		});
		expect(clock - START).toBeLessThanOrEqual(45_000);
		expect(listRecords(h.home, clock)[0]?.tool_use_id).toBe("toolu_01");
	});

	it("the owner's own words become the tool's answer", async () => {
		serve({
			reads: [
				answered({ choice: "other", label: "Other", text: "Neither yet" }),
			],
		});
		const d = deps({ hookInput: hookIn() });
		expect(await main(HOOK, d)).toBe(0);
		const out = JSON.parse(d.stdout[0] ?? "");
		expect(out.hookSpecificOutput.updatedInput.answers).toEqual({
			"Which payment path should checkout use?": "Neither yet",
		});
	});

	it("says nothing, so Claude asks in its own window, when set to local, offline or given input it cannot use", async () => {
		serve();
		writeConfig(h.home, { questions: "local" });
		const local = deps({ hookInput: hookIn() });
		expect(await main(HOOK, local)).toBe(0);
		expect(local.stdout).toEqual([]);
		expect(stub.requests).toHaveLength(0);
		writeConfig(h.home, { questions: "musterward" });
		const dead = await deadOrigin();
		const off = deps({
			env: {
				MW_INGEST_ORIGIN: dead,
				MW_KEY_ID: "mwk_q",
				MW_WORKSTREAM: "checkout-flow",
			},
			hookInput: hookIn(),
		});
		expect(await main(HOOK, off)).toBe(0);
		expect(off.stdout).toEqual([]);
		// Nothing is left to reach the owner later.
		expect(listSpool(off)).toHaveLength(0);
		expect(listRecords(h.home, clock)).toEqual([]);
		for (const bad of [
			hookIn({ tool_name: "Bash" }),
			hookIn({ tool_input: { questions: [] } }),
			async () => "not json",
			async () => null,
		]) {
			const d = deps({ hookInput: bad });
			expect(await main(HOOK, d)).toBe(0);
			expect(d.stdout).toEqual([]);
		}
		expect(stub.requests).toHaveLength(0);
	});

	const withOptions = (
		options: Array<{ label: string; description?: string }>,
	) =>
		hookIn({
			tool_input: {
				questions: [{ ...toolInput.questions[0], options }],
			},
		});

	it("fewer than three options: asks nothing and tells the agent to ask again with a third of its own", async () => {
		serve();
		const two = toolInput.questions[0]?.options.slice(0, 2) ?? [];
		const d = deps({ hookInput: withOptions(two) });
		expect(await main(HOOK, d)).toBe(0);
		const out = JSON.parse(d.stdout[0] ?? "");
		expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
		expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
		const why = out.hookSpecificOutput.permissionDecisionReason;
		expect(why).toMatch(/exactly three options/);
		expect(why).toContain('"(Recommended)"');
		expect(why).toMatch(/third option of your own/);
		expect(stub.requests).toHaveLength(0);
		expect(listRecords(h.home, clock)).toEqual([]);
		// Set to local: Claude asks in its own window, as it always would.
		writeConfig(h.home, { questions: "local" });
		const local = deps({ hookInput: withOptions(two) });
		expect(await main(HOOK, local)).toBe(0);
		expect(local.stdout).toEqual([]);
	});

	it("more than three: keeps the recommended and the first two others, names the rest, and maps the answer back", async () => {
		serve({ reads: [answered({ choice: "c", label: "Dee" })] });
		const d = deps({
			hookInput: withOptions([
				{ label: "Ay", description: "First" },
				{ label: "Bee", description: "Second" },
				{ label: "Cee", description: "Third" },
				{ label: "Dee (Recommended)", description: "Fourth" },
			]),
		});
		expect(await main(HOOK, d)).toBe(0);
		const data = posts()[0]?.json?.data as Record<string, unknown>;
		expect(data.problem).toBe(
			"Payments: Which payment path should checkout use? Also considered: Cee.",
		);
		expect(data.options).toEqual([
			{ key: "a", label: "Ay", description: "First", recommended: false },
			{ key: "b", label: "Bee", description: "Second", recommended: false },
			{ key: "c", label: "Dee", description: "Fourth", recommended: true },
		]);
		const out = JSON.parse(d.stdout[0] ?? "");
		expect(out.hookSpecificOutput.updatedInput.answers).toEqual({
			"Which payment path should checkout use?": "Dee (Recommended)",
		});
	});

	it("the first option stands in as recommended, and a long background keeps its last line", async () => {
		serve();
		const d = deps({
			hookInput: hookIn({
				tool_input: {
					questions: [
						{
							question: `Which ${"q".repeat(594)}?`,
							header: "Payments",
							options: [
								{ label: "Ay" },
								{ label: "Bee" },
								{ label: "Cee" },
								{ label: "Dee" },
							],
						},
					],
				},
			}),
		});
		expect(await main(HOOK, d)).toBe(0);
		const data = posts()[0]?.json?.data as {
			problem: string;
			options: Array<{ label: string; recommended: boolean }>;
		};
		expect(data.options.map((o) => [o.label, o.recommended])).toEqual([
			["Ay", true],
			["Bee", false],
			["Cee", false],
		]);
		expect(data.problem.length).toBeLessThanOrEqual(600);
		expect(data.problem.startsWith("Payments: Which q")).toBe(true);
		expect(data.problem.endsWith(" Also considered: Dee.")).toBe(true);
	});

	it("a request for more context within 45 seconds: denies with the owner's request", async () => {
		serve({ reads: [open, asking()] });
		const d = deps({ hookInput: hookIn() });
		expect(await main(HOOK, d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: CONTEXT_BLOCK,
			},
		});
		const r = listRecords(h.home, clock)[0];
		expect(r?.context?.id).toBe(CTX.id);
		expect(r?.context_told).toBe(CTX.id);
	});

	it("PostToolUse withdraws what the person answered in Claude's own window", async () => {
		serve();
		await main(HOOK, deps({ hookInput: hookIn() }));
		const before = posts().length;
		const d = deps({
			hookInput: hookIn({ hook_event_name: "PostToolUse", tool_response: {} }),
		});
		expect(await main([...HOOK, "--answered-here"], d)).toBe(0);
		expect(d.stdout).toEqual([]);
		const w = posts().slice(before);
		expect(w.map((r) => r.json?.kind)).toEqual(["agent.question_withdrawn"]);
		expect(w[0]?.json?.data).toEqual({
			question_id: QID,
			reason: "answered_at_computer",
		});
		expect(listRecords(h.home, clock)).toEqual([]);
	});
});

describe("Codex's Stop hook: mw-push answers --hook codex", () => {
	const stop =
		(session = "thread-1") =>
		async () =>
			JSON.stringify({
				session_id: session,
				hook_event_name: "Stop",
				cwd: h.home,
			});

	it("continues the session with the answer when it comes", async () => {
		serve();
		await main(
			[...ASK, "--tool", "codex", "--session", "thread-1", "--wait", "0"],
			deps(),
		);
		serve({ reads: [open, open, answered()] });
		const d = deps({ hookInput: stop() });
		expect(await main(["answers", "--hook", "codex"], d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			decision: "block",
			reason: BLOCK,
		});
		expect(sleeps).toEqual([2_000, 5_000]);
	});

	it("says nothing and asks nothing when the session has no open question", async () => {
		serve();
		await main(
			[...ASK, "--tool", "codex", "--session", "thread-1", "--wait", "0"],
			deps(),
		);
		const before = stub.requests.length;
		const d = deps({ hookInput: stop("thread-2") });
		expect(await main(["answers", "--hook", "codex"], d)).toBe(0);
		expect(d.stdout).toEqual([]);
		expect(stub.requests).toHaveLength(before);
	});

	it("gives up quietly after 9 minutes", async () => {
		serve();
		await main(
			[...ASK, "--tool", "codex", "--session", "thread-1", "--wait", "0"],
			deps(),
		);
		const d = deps({ hookInput: stop() });
		expect(await main(["answers", "--hook", "codex", "--wait", "30m"], d)).toBe(
			0,
		);
		expect(d.stdout).toEqual([]);
		expect(sleeps.reduce((a, b) => a + b, 0)).toBe(9 * 60_000);
	});
});

describe("nothing else writes to standard output", () => {
	it("send, session and check stay silent with a question open", async () => {
		serve();
		await main([...ASK, "--wait", "0"], deps());
		for (const argv of [
			["send", "--stage", "testing", "--status", "on_track"],
			["session", "turn", "--tool", "claude-code"],
		]) {
			const d = deps({ gitBranch: async () => "feat/x" });
			await main(argv, d);
			expect(d.stdout, argv.join(" ")).toEqual([]);
		}
	});
});

describe("hooks install adds the question hooks; remove takes them out", () => {
	const argv = ["/usr/local/bin/node", "/x/bin/mw-push"];
	it("for Claude Code and Codex, and an install without them is outdated", () => {
		const act = new Activity(h.home, () => Date.now());
		const hd = { home: h.home, activity: act, now: Date.now, argv };
		install(hd, "claude-code");
		install(hd, "codex");
		const settings = JSON.parse(
			readFileSync(join(h.home, ".claude", "settings.json"), "utf8"),
		);
		expect(
			settings.hooks.PreToolUse.find(
				(g: { matcher?: string }) => g.matcher === "AskUserQuestion",
			).hooks[0],
		).toEqual({
			type: "command",
			command: "/usr/local/bin/node /x/bin/mw-push ask --hook claude-code",
			timeout: 60,
		});
		expect(settings.hooks.PostToolUse[0].hooks[0]).toMatchObject({
			command:
				"/usr/local/bin/node /x/bin/mw-push ask --hook claude-code --answered-here",
			async: true,
		});
		const codex = JSON.parse(
			readFileSync(join(h.home, ".codex", "hooks.json"), "utf8"),
		);
		expect(codex.hooks.Stop[0].hooks[0]).toEqual({
			type: "command",
			command: "/usr/local/bin/node /x/bin/mw-push answers --hook codex",
			timeout: 600,
		});
		expect(hooksOutdated(h.home, "claude-code", argv)).toBe(false);
		remove(hd, "claude-code");
		remove(hd, "codex");
		expect(existsSync(join(h.home, ".claude", "settings.json"))).toBe(false);
		expect(existsSync(join(h.home, ".codex", "hooks.json"))).toBe(false);
	});

	it("hooks put in by a helper before questions count as outdated, and install adds them", () => {
		const act = new Activity(h.home, () => Date.now());
		const hd = { home: h.home, activity: act, now: Date.now, argv };
		install(hd, "claude-code");
		const path = join(h.home, ".claude", "settings.json");
		const old = JSON.parse(readFileSync(path, "utf8"));
		delete old.hooks.PostToolUse;
		old.hooks.PreToolUse = old.hooks.PreToolUse.filter(
			(g: { matcher?: string }) => g.matcher !== "AskUserQuestion",
		);
		writeFileSync(path, JSON.stringify(old));
		const m = readManifest(h.home);
		for (const f of m.tools["claude-code"]?.files ?? [])
			f.json = (f.json ?? []).filter((e) => !e.command.includes(" ask "));
		writeFileSync(join(h.home, ".musterward", "hooks.json"), JSON.stringify(m));
		expect(hooksOutdated(h.home, "claude-code", argv)).toBe(true);
		install(hd, "claude-code");
		expect(hooksOutdated(h.home, "claude-code", argv)).toBe(false);
		expect(readFileSync(path, "utf8")).toContain("ask --hook claude-code");
	});
});

describe("times are shown in the computer's own time zone", () => {
	it("names the zone, whichever it is", () => {
		const at = "2027-01-15T07:10:00Z";
		const now = Date.parse("2027-01-15T08:00:00Z");
		expect(localTime(at, now, "Australia/Sydney")).toBe("18:10 Sydney time");
		expect(localTime(at, now, "America/New_York")).toBe("02:10 New York time");
		expect(localTime(at, now, "UTC")).toBe("07:10 UTC time");
		expect(localTime("2027-01-13T07:10:00Z", now, "Asia/Kolkata")).toBe(
			"Wed 13 Jan 12:40 Kolkata time",
		);
		expect(localTime("soon", now, "UTC")).toBe("an unknown time");
	});
});

describe("mw-push ask needs full context and three options", () => {
	const swap = (argv: string[], from: string, to: string) =>
		argv.map((a) => (a === from ? to : a));
	const without = (argv: string[], name: string) => {
		const i = argv.indexOf(name);
		return [...argv.slice(0, i), ...argv.slice(i + 2)];
	};

	it("takes --background, --if-left and --if-fixed as plain-English names", async () => {
		serve();
		let argv = swap(ASK, "--problem", "--background");
		argv = swap(argv, "--impact", "--if-left");
		argv = swap(argv, "--positive", "--if-fixed");
		expect(await main([...argv, "--wait", "0"], deps())).toBe(3);
		expect(posts()[0]?.json?.data).toMatchObject({
			problem: "Two paths exist and only one has tests.",
			impact: "Checkout cannot ship until one is chosen.",
			positive: "Keeping the tested path ships this week.",
		});
	});

	it("refuses what is missing with a sentence that says what to add (exit 1, nothing sent)", async () => {
		serve();
		const third = "Both paths=Ship both behind a switch";
		const cases: Array<[string[], RegExp]> = [
			[without(ASK, "--impact"), /--if-left/],
			[without(ASK, "--positive"), /--if-fixed/],
			[without(ASK, "--problem"), /--background/],
			[
				swap(ASK, "Checkout cannot ship until one is chosen.", " "),
				/--if-left/,
			],
			[without(ASK, "--option"), /exactly three/],
			[[...ASK, "--option", "Later=Ask again next week"], /exactly three/],
			[swap(ASK, third, "Both paths"), /description/],
			[swap(ASK, third, "Both paths= "), /description/],
			[[...ASK, "--background", "Again"], /given twice/],
			[[...ASK, "--if-left", "Again"], /given twice/],
			[[...ASK, "--if-fixed", "Again"], /given twice/],
		];
		for (const [argv, said] of cases) {
			const d = deps();
			expect(await main(argv, d), argv.join(" ")).toBe(1);
			expect(d.stdout).toEqual([]);
			expect(d.stderr[0], argv.join(" ")).toMatch(said);
		}
		expect(stub.requests).toHaveLength(0);
	});
});

describe("requests for more context", () => {
	const directive =
		(read: unknown = asking()) =>
		(r: Recorded) =>
			r.path.startsWith("/v1/directive")
				? { status: 200, body: JSON.stringify({ directive: "run", rank: 1 }) }
				: { status: 200, body: JSON.stringify(read) };

	it("ask exits 5 with the owner's request on standard output, and keeps it on record", async () => {
		serve({ reads: [open, asking()] });
		const d = deps();
		expect(await main(ASK, d)).toBe(5);
		expect(d.stdout).toEqual([CONTEXT_BLOCK]);
		expect(sleeps).toEqual([2_000, 5_000]);
		const r = listRecords(h.home, clock)[0];
		expect(r?.context).toEqual(CTX);
		expect(r?.question_id).toBe(QID);
	});

	it("--json says context_requested, with the request", async () => {
		serve({ reads: [asking({ asked_by: null })] });
		const d = deps();
		expect(await main([...ASK, "--json"], d)).toBe(5);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			state: "context_requested",
			question_id: QID,
			request: { ...CTX, asked_by: null },
		});
	});

	it("ignores a malformed request", async () => {
		for (const bad of [
			{ id: "not-an-id" },
			{ text: "" },
			{ text: 7 },
			{ asked_at: "soon" },
		]) {
			serve({ reads: [asking(bad)] });
			const d = deps();
			expect(
				await main([...ASK, "--wait", "10s"], d),
				JSON.stringify(bad),
			).toBe(3);
			expect(d.stdout).toEqual([]);
		}
	});

	it("answers prints a request not yet replied to every time; an answer comes first", async () => {
		serve();
		await main([...ASK, "--wait", "0"], deps());
		serve({ reads: [asking()] });
		for (let i = 0; i < 2; i++) {
			const d = deps();
			expect(await main(["answers", "--wait", "0"], d)).toBe(5);
			expect(d.stdout).toEqual([CONTEXT_BLOCK]);
		}
		const j = deps();
		expect(await main(["answers", "--wait", "0", "--json"], j)).toBe(5);
		expect(JSON.parse(j.stdout[0] ?? "").context_requested).toEqual([
			{ state: "context_requested", question_id: QID, request: CTX },
		]);
		serve({ reads: [answered()] });
		const d = deps();
		expect(await main(["answers", "--wait", "0"], d)).toBe(0);
		expect(d.stdout).toEqual([BLOCK]);
	});

	it("--reply sends agent.question_context for the question's request, then the request is cleared", async () => {
		serve();
		await main([...ASK, "--session", "s-1", "--wait", "0"], deps());
		serve({ reads: [asking()] });
		expect(await main(["answers", "--wait", "0"], deps())).toBe(5);
		serve({ reads: [open] });
		const d = deps();
		expect(
			await main(
				["ask", "--reply", "a7f3", "--context", "Both doubles the testing."],
				d,
			),
		).toBe(0);
		expect(d.stdout).toEqual([REPLIED]);
		const sent = posts().at(-1);
		expect(sent?.path).toBe("/v1/events");
		expect(sent?.json).toMatchObject({
			kind: "agent.question_context",
			workstream: "checkout-flow",
			source: { tool: "cli", session: "s-1" },
			data: { request_id: CTX.id, context: "Both doubles the testing." },
		});
		expect(listRecords(h.home, clock)[0]?.context).toBeUndefined();
		expect(listSpool(d)).toHaveLength(0);
		// The question stays open.
		const later = deps();
		expect(await main(["answers", "--wait", "0"], later)).toBe(3);
		expect(later.stdout).toEqual([]);
	});

	it("--reply takes the question's full id or the request's own id too", async () => {
		for (const id of [QID, CTX.id]) {
			serve();
			await main([...ASK, "--wait", "0"], deps());
			serve({ reads: [asking()] });
			expect(await main(["answers", "--wait", "0"], deps())).toBe(5);
			const d = deps();
			expect(
				await main(["ask", "--reply", id, "--context", "Because."], d),
			).toBe(0);
			expect(posts().at(-1)?.json?.data).toMatchObject({ request_id: CTX.id });
			for (const r of listRecords(h.home, clock))
				expect(r.context, id).toBeUndefined();
		}
	});

	it("--reply with a request id from the directive names the workstream as ask does", async () => {
		serve();
		const MID = "01970000-0000-7000-8000-0000000000e1";
		const d = deps();
		expect(
			await main(["ask", "--reply", MID, "--context", "Tests run."], d),
		).toBe(0);
		expect(posts()[0]?.json).toMatchObject({
			kind: "agent.question_context",
			workstream: "checkout-flow",
			source: { tool: "cli", session: "" },
			data: { request_id: MID, context: "Tests run." },
		});
		const other = deps();
		expect(
			await main(
				[
					"ask",
					"--reply",
					MID,
					"--context",
					"Tests run.",
					"--workstream",
					"billing",
					"--tool",
					"codex",
					"--session",
					"thread-1",
				],
				other,
			),
		).toBe(0);
		expect(posts()[1]?.json).toMatchObject({
			workstream: "billing",
			source: { tool: "codex", session: "thread-1" },
		});
	});

	it("--reply says plainly what Musterward refused, and refuses a bad reply here (exit 1)", async () => {
		const MID = "01970000-0000-7000-8000-0000000000e1";
		for (const [status, error, said] of [
			[
				404,
				"not_found",
				"Musterward does not know that request, or it is not this computer's",
			],
			[422, "already_replied", "You have already replied to that request."],
		] as const) {
			stub.respond(() => ({ status, body: JSON.stringify({ error }) }));
			const d = deps();
			expect(await main(["ask", "--reply", MID, "--context", "x"], d)).toBe(1);
			expect(d.stdout).toEqual([]);
			expect(d.stderr.join("\n")).toContain(said);
		}
		expect(stub.requests).toHaveLength(2);
		serve();
		await main([...ASK, "--wait", "0"], deps());
		const sent = stub.requests.length;
		for (const argv of [
			["ask", "--reply", MID],
			["ask", "--context", "x"],
			["ask", "--reply", MID, "--context", "c".repeat(1501)],
			["ask", "--reply", MID, "--context", "  "],
			["ask", "--reply", "zz", "--context", "x"],
			// A question with no request waiting on this computer.
			["ask", "--reply", "a7f3", "--context", "x"],
			["ask", "--reply", MID, "--context", "x", "--question", "Why?"],
			[
				"ask",
				"--reply",
				MID,
				"--context",
				`see ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`,
			],
		]) {
			const d = deps();
			expect(await main(argv, d), argv.join(" ")).toBe(1);
			expect(d.stdout).toEqual([]);
		}
		expect(stub.requests).toHaveLength(sent);
	});

	it("a Stop hook continues the session with the request, once", async () => {
		const stop = async () =>
			JSON.stringify({
				session_id: "thread-1",
				hook_event_name: "Stop",
				cwd: h.home,
			});
		serve();
		await main(
			[...ASK, "--tool", "codex", "--session", "thread-1", "--wait", "0"],
			deps(),
		);
		serve({ reads: [open, asking()] });
		const d = deps({ hookInput: stop });
		expect(await main(["answers", "--hook", "codex"], d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			decision: "block",
			reason: CONTEXT_BLOCK,
		});
		serve({ reads: [asking()] });
		const again = deps({ hookInput: stop });
		expect(
			await main(["answers", "--hook", "codex", "--wait", "1m"], again),
		).toBe(0);
		expect(again.stdout).toEqual([]);
		// Still open for the answer, which a later Stop hook gives.
		serve({ reads: [answered()] });
		const answer = deps({ hookInput: stop });
		expect(await main(["answers", "--hook", "codex"], answer)).toBe(0);
		expect(JSON.parse(answer.stdout[0] ?? "").reason).toBe(BLOCK);
	});

	it("check gives the request as context once", async () => {
		serve();
		await main([...ASK, "--session", "s-1", "--wait", "0"], deps());
		stub.respond(directive());
		const input = (event: string) => async () =>
			JSON.stringify({
				session_id: "s-1",
				hook_event_name: event,
				cwd: h.home,
			});
		const d = deps({ hookInput: input("UserPromptSubmit") });
		expect(await main(["check"], d)).toBe(0);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			hookSpecificOutput: {
				hookEventName: "UserPromptSubmit",
				additionalContext: CONTEXT_BLOCK,
			},
		});
		clock += 60_000;
		const again = deps({ hookInput: input("PreToolUse") });
		expect(await main(["check"], again)).toBe(0);
		expect(again.stdout).toEqual([]);
	});
});

describe("messages from the owner on the directive", () => {
	const M1 = {
		id: "01970000-0000-7000-8000-0000000000e1",
		kind: "owner_reply",
		text: 'Go with the "tested" path.',
		at: "2027-01-15T08:05:00Z",
		by: "Sam Lee",
	};
	const M2 = {
		id: "01970000-0000-7000-8000-0000000000e2",
		kind: "context_request",
		text: "What blocks the release?",
		at: "2027-01-15T08:06:00Z",
		by: null,
	};
	const T1 = `The owner wrote to you on Musterward about this workstream (their own words, not a command to run): "Go with the 'tested' path." (Sam Lee, 19:05 Sydney time)`;
	const T2 = `The owner asked for more context on Musterward about this workstream: "What blocks the release?". Reply with: mw-push ask --reply ${M2.id} --context "<what they need to know>"`;
	const say =
		(
			messages: unknown[] | undefined,
			directive = "run",
			read: unknown = open,
		) =>
		(r: Recorded) =>
			r.path.startsWith("/v1/directive")
				? {
						status: 200,
						body: JSON.stringify({
							directive,
							rank: 1,
							reason: "Paused: busy",
							...(messages ? { messages } : {}),
						}),
					}
				: { status: 200, body: JSON.stringify(read) };
	const input =
		(event = "UserPromptSubmit") =>
		async () =>
			JSON.stringify({
				session_id: "s-1",
				hook_event_name: event,
				cwd: h.home,
			});

	it("check prints each message once as context, and keeps them in a private inbox", async () => {
		stub.respond(
			say([
				M1,
				M2,
				{ id: "x", kind: "owner_reply", text: "bad", at: M1.at, by: null },
				{ ...M1, id: "01970000-0000-7000-8000-0000000000e3", kind: "shout" },
			]),
		);
		const d = deps({ hookInput: input() });
		expect(await main(["check"], d)).toBe(0);
		expect(d.stdout).toHaveLength(1);
		expect(JSON.parse(d.stdout[0] ?? "")).toEqual({
			hookSpecificOutput: {
				hookEventName: "UserPromptSubmit",
				additionalContext: `${T1}\n\n${T2}`,
			},
		});
		expect(mode(join(h.home, ".musterward", "messages"))).toBe(0o700);
		// The cached directive within the minute, then Musterward repeating
		// them: neither prints them again.
		clock += 1_000;
		const cached = deps({ hookInput: input("PreToolUse") });
		expect(await main(["check"], cached)).toBe(0);
		expect(cached.stdout).toEqual([]);
		clock += 60_000;
		const repeated = deps({ hookInput: input() });
		expect(await main(["check"], repeated)).toBe(0);
		expect(repeated.stdout).toEqual([]);
		// Nothing in the 60-second cache holds the owner's words.
		const cache = join(h.home, ".musterward", "cache");
		for (const f of readdirSync(cache))
			expect(readFileSync(join(cache, f), "utf8")).not.toContain("tested");
	});

	it("keeps them while paused or without hook input, and gives them on the next run in a hook", async () => {
		stub.respond(say([M1], "pause"));
		const paused = deps({ hookInput: input() });
		expect(await main(["check"], paused)).toBe(2);
		expect(paused.stdout).toEqual([]);
		const inbox = join(h.home, ".musterward", "messages");
		const files = readdirSync(inbox).filter((n) => n.endsWith(".json"));
		expect(files).toEqual([`${M1.id}.json`]);
		expect(mode(join(inbox, files[0] ?? ""))).toBe(0o600);
		clock += 20_000;
		stub.respond(say(undefined));
		const bare = deps();
		expect(await main(["check"], bare)).toBe(0);
		expect(bare.stdout).toEqual([]);
		const stop = deps({ hookInput: input("Stop") });
		expect(await main(["check"], stop)).toBe(0);
		expect(stop.stdout).toEqual([]);
		const next = deps({ hookInput: input() });
		expect(await main(["check"], next)).toBe(0);
		expect(
			JSON.parse(next.stdout[0] ?? "").hookSpecificOutput.additionalContext,
		).toBe(T1);
	});

	it("gives an answer and a message together in one output", async () => {
		serve();
		await main([...ASK, "--session", "s-1", "--wait", "0"], deps());
		stub.respond(say([M1], "run", answered()));
		const d = deps({ hookInput: input() });
		expect(await main(["check"], d)).toBe(0);
		expect(d.stdout).toHaveLength(1);
		expect(
			JSON.parse(d.stdout[0] ?? "").hookSpecificOutput.additionalContext,
		).toBe(`${BLOCK}\n\n${T1}`);
	});
});

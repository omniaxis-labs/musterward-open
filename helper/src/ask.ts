import type { KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { briefsForSession } from "./briefs.ts";
import { branchSlug, KEY_ID, readConfig } from "./config.ts";
import {
	type Delivery,
	deliver,
	type Policy,
	SESSION_POLICY,
} from "./deliver.ts";
import { boundFor, ingestOrigin, keyProblemElsewhere } from "./destination.ts";
import {
	ASKING_TOOLS,
	checkEvent,
	cutText,
	findSecretField,
	MAX_BODY_BYTES,
	OPTION_KEYS,
	QUESTION_ID,
	type QuestionOption,
	type WithdrawReason,
} from "./event.ts";
import type { Deps } from "./index.ts";
import { cleanText } from "./intake/text.ts";
import { keyProblem, loadKey, validLabel } from "./keys.ts";
import { logCall } from "./log.ts";
import { claimMessages, messageText } from "./messages.ts";
import {
	answerBlock,
	answerJson,
	anyQuestions,
	type ContextRequest,
	claimUsed,
	contextBlock,
	contextJson,
	isUsed,
	listRecords,
	type Outcome,
	outcomeOf,
	parseDuration,
	type QuestionRecord,
	questionIdOf,
	READ_TIMEOUT_MS,
	readQuestion,
	removeRecord,
	saveRecord,
	shortId,
	waitForAnswers,
} from "./questions.ts";
import { repositoryOption } from "./repository-option.ts";
import { parseHookInput } from "./session.ts";
import { ingestUrl, uuidv7 } from "./sign.ts";
import { removeSpooled, setAside, spoolDir, writeSpool } from "./spool.ts";
import { localTime, timeZoneOf } from "./times.ts";

/**
 * mw-push ask and mw-push answers: an agent asks
 * the owner on Musterward and picks the answer up, and the hook modes that
 * do the same for Claude Code's own question tool and for Codex.
 *
 * Exit codes, for `ask` and `answers` alike (never 2, which a hook takes
 * as "block"):
 *
 *   0  answered: the answer is on standard output, once;
 *   3  not answered yet (or Musterward could not be reached and the
 *      question waits in the spool): standard output is empty, standard
 *      error says which question and when it ends;
 *   4  no answer will come: it expired, was withdrawn, or was already given;
 *   5  the owner wants more context before answering: the request is
 *      on standard output, once per call, with how to reply (`mw-push ask
 *      --reply <id> --context <text>`); the question stays open;
 *   1  a problem with the command.
 *
 * In a hook mode (--hook) the exit is always 0 and standard output is the
 * tool's own JSON or nothing, so a hook never stands in the way of work.
 * The answer is never made up: no answer read from Musterward, no output.
 */

export const ASK_USAGE = `Usage: mw-push ask --question <text> --background <text>
         --if-left <text> --if-fixed <text> [--negative <text>]
         --option "Label=Description" (exactly three times) --recommend <n|label>
         [--safe <n|label>] [--blocking] [--wait 9m] [--expires 8h]
         [--workstream <slug>] [--tool claude-code|codex|cli] [--session <id>] [--json]
       mw-push ask --reply <question or request id> --context <text>
  --background (or --problem)  what the owner needs to know to decide
  --if-left (or --impact)      what happens if we leave it
  --if-fixed (or --positive)   what fixing it gains
Exit 0 answered, 3 not answered yet, 4 no answer will come, 5 the owner
wants more context (reply with --reply and --context), 1 a problem.`;
export const ANSWERS_USAGE =
	"Usage: mw-push answers [--question <id>] [--wait 9m] [--hook claude-code|codex] [--json]";

/** `ask` waits this long by default: under both tools' 10-minute limits. */
export const ASK_WAIT_MS = 9 * 60_000;
/** The Claude Code hook waits this long in all (its own limit is 60 s). */
export const HOOK_WAIT_MS = 45_000;
/** The longest any wait may be. */
const MAX_WAIT_MS = 24 * 3_600_000;
/** `check` reads a question at most this often. */
export const CHECK_READ_EVERY_MS = 30_000;
/** `check` leaves a question to the hook that asked it for this long. */
const HOOK_OWNS_MS = 70_000;

/** Sending an ask: as `send` does, about 10 s in all, then the spool. */
export const ASK_POLICY: Policy = {
	command: "ask",
	waits: [1_000, 5_000],
	attemptTimeoutMs: 4_000,
	budgetMs: 10_000,
	maxRetryAfterMs: 10_000,
};
/** From a hook, which has 60 s in all: one wait, at most 8 s. */
const HOOK_POLICY: Policy = {
	command: "ask",
	waits: [1_000],
	attemptTimeoutMs: 4_000,
	budgetMs: 8_000,
	maxRetryAfterMs: 2_000,
};

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The plain-English names for ask's fields, and the names they stand for. */
const ALIASES = [
	["background", "problem"],
	["if-left", "impact"],
	["if-fixed", "positive"],
] as const;
/** What `ask --reply` takes. */
const REPLY_NAMES = [
	"reply",
	"context",
	"workstream",
	"repository",
	"tool",
	"session",
	"key-id",
	"label",
];
/** The owner's request comes back in a reply of at most this long. */
const REPLY_MAX = 1500;
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const DEFAULT_LABEL = "default";

type Parsed = {
	values: Map<string, string>;
	flags: Set<string>;
	options: string[];
};

/** As index.ts parses options, with --option allowed more than once. */
function parseArgs(
	argv: string[],
	valueNames: readonly string[],
	flagNames: readonly string[],
): Parsed | string {
	const values = new Map<string, string>();
	const flags = new Set<string>();
	const options: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (!arg.startsWith("--"))
			return `Unexpected argument in position ${i + 1}`;
		const eq = arg.indexOf("=");
		const name = arg.slice(2, eq === -1 ? undefined : eq);
		if (flagNames.includes(name) && eq === -1) {
			flags.add(name);
			continue;
		}
		if (name !== "option" && !valueNames.includes(name))
			return `Unknown option ${/^[a-z][a-z-]{0,30}$/.test(name) ? `--${name}` : "(not shown)"}`;
		const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
		if (value === undefined) return `--${name} needs a value`;
		if (name === "option") {
			options.push(value);
			continue;
		}
		if (values.has(name)) return `--${name} is given twice`;
		values.set(name, value);
	}
	return { values, flags, options };
}

const pick = (...values: Array<string | undefined>) =>
	values.find((v) => v !== undefined && v !== "");

function isoSeconds(ms: number): string {
	return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

type Connection = { keyId: string; label: string; url: URL };

/** The key and the one place to send to, or why there is none. */
function connection(
	d: Deps,
	v: (k: string) => string | undefined,
): Connection | { problem: string; connected: boolean } {
	const config = readConfig(d.home);
	const keyId = pick(v("key-id"), d.env.MW_KEY_ID, config.key_id);
	if (!keyId || !KEY_ID.test(keyId))
		return {
			connected: false,
			problem:
				"This computer is not connected to Musterward: run mw-push connect, or pass --key-id",
		};
	const label =
		pick(v("label"), d.env.MW_KEY_LABEL, config.label) ?? DEFAULT_LABEL;
	if (!validLabel(label))
		return {
			connected: true,
			problem: "The key label must be the plain name given to mw-push init",
		};
	const url = ingestUrl(ingestOrigin(d));
	if (!url.ok) return { connected: true, problem: url.problem };
	const elsewhere = keyProblemElsewhere(d, v);
	if (elsewhere) return { connected: true, problem: elsewhere };
	return { keyId, label, url: url.url };
}

/**
 * Whether a question on record is this key's, asked at the place `c` names:
 * it is sent again, read and withdrawn only there.
 */
function askedAt(
	d: Deps,
	r: QuestionRecord,
	c: { keyId: string; url: URL },
): boolean {
	return r.key_id === c.keyId && boundFor(d, r.origin) === c.url.origin;
}

async function workstreamOf(
	d: Deps,
	given: string | undefined,
	cwd?: string,
): Promise<string | undefined> {
	const w = pick(given, d.env.MW_WORKSTREAM);
	if (w !== undefined) return w;
	try {
		const branch = await d.gitBranch(cwd);
		return branch === null ? undefined : (branchSlug(branch) ?? undefined);
	} catch {
		return undefined;
	}
}

async function repositoryOf(
	d: Deps,
	given: string | undefined,
	cwd?: string,
): Promise<string | null | false> {
	if (given !== undefined) return repositoryOption(given) ?? false;
	try {
		return (await d.gitRemote?.(cwd)) ?? null;
	} catch {
		return null;
	}
}

/** Cleaned and cut to fit, as the server will store it. */
function fit(s: string, max: number): string {
	return cutText(cleanText(s).trim(), max).trim();
}

type Sent =
	| { kind: "sent"; record: QuestionRecord; privateKey: KeyObject }
	/** Kept in the spool: Musterward could not be reached, or the key did not answer. */
	| { kind: "spooled"; record: QuestionRecord }
	| { kind: "refused"; message: string };

const QUESTION_REFUSALS: Record<string, string> = {
	question_limit:
		"This computer, or the workspace, already has as many questions waiting for the owner as it can hold. Wait for an answer, or carry on with other work.",
	invalid_options: "the options were not valid",
	invalid_event: "the question was not valid",
	secret_refused: "it held text that looks like a secret",
	event_id_conflict: "this event id was already used for a different event",
	rate_limited: "too many questions this hour",
	unauthorised:
		"the key is unknown, revoked or expired, or this computer's clock is more than 5 minutes off",
	forbidden: "the key's organisation or product is closed",
	not_found: "Musterward does not know that question",
};

function refusal(r: {
	result: Delivery;
	status?: number;
	reason?: string;
}): string {
	if (r.status !== undefined && r.status >= 300 && r.status < 400)
		return `Musterward answered with a redirect (${r.status}), which this client never follows. Check MW_INGEST_ORIGIN.`;
	if (r.reason === "question_limit")
		return QUESTION_REFUSALS.question_limit as string;
	const why = r.reason ? QUESTION_REFUSALS[r.reason] : undefined;
	return `Musterward refused the question (${r.status ?? "no status"}${why ? `: ${why}` : ""}).`;
}

/**
 * Checks, spools and sends one question event, as `send` does: refused
 * here if not valid or secret-shaped; written to the spool (and recorded
 * as open) before the key is read, so nothing is lost.
 */
async function sendQuestion(
	d: Deps,
	candidate: Record<string, unknown>,
	o: Connection & {
		start: number;
		policy: Policy;
		tool_use_id?: string;
	},
): Promise<Sent> {
	const now = d.now();
	const checked = checkEvent(candidate, now);
	if (!checked.ok)
		return {
			kind: "refused",
			message: `Not sent. Fix these and try again:\n${checked.problems.map((p) => `  ${p}`).join("\n")}`,
		};
	const event = checked.event;
	if (event.kind !== "agent.question")
		return { kind: "refused", message: "Not sent: not a question." };
	const secret = findSecretField(event);
	if (secret) {
		logCall(d.home, now, {
			command: "ask",
			outcome: "refused_locally",
			event_id: event.event_id,
			reason: `secret:${secret.rule}`,
		});
		return {
			kind: "refused",
			message: `Not sent: the ${secret.field} looks like it holds a secret (${secret.rule}). Take it out and try again.`,
		};
	}
	const body = JSON.stringify(event);
	if (Buffer.byteLength(body) > MAX_BODY_BYTES)
		return {
			kind: "refused",
			message: "Not sent: the question is larger than 16 KB.",
		};
	const path = writeSpool(d, event.event_id, {
		v: 1,
		key_id: o.keyId,
		label: o.label,
		origin: o.url.origin,
		spooled_at: new Date(now).toISOString(),
		body,
	});
	const record: QuestionRecord = {
		v: 1,
		event_id: event.event_id,
		question_id: null,
		body,
		key_id: o.keyId,
		label: o.label,
		origin: o.url.origin,
		workstream: event.workstream,
		...(event.repository ? { repository: event.repository } : {}),
		session: event.source.session,
		tool: event.source.tool,
		...(o.tool_use_id ? { tool_use_id: o.tool_use_id } : {}),
		prompt: event.data.prompt,
		asked_at: new Date(now).toISOString(),
		expires_at: new Date(
			now + (event.data.wait_minutes ?? 480) * 60_000,
		).toISOString(),
	};
	saveRecord(d.home, record);
	const k = await loadKey(d, o.label);
	if (!k.ok) {
		if (k.reason === "unavailable") {
			logCall(d.home, d.now(), {
				command: "ask",
				outcome: "spooled",
				event_id: event.event_id,
				reason: "key_unavailable",
			});
			return { kind: "spooled", record };
		}
		removeSpooled(path);
		removeRecord(d.home, record.event_id);
		return { kind: "refused", message: keyProblem(o.label, k.reason) };
	}
	const r = await deliver(d, o.policy, {
		url: o.url,
		keyId: o.keyId,
		privateKey: k.key,
		eventId: event.event_id,
		body,
		startMs: o.start,
		summary: "Sent a question for the owner to Musterward",
		logged: loggedQuestion(event),
	});
	if (r.result === "accepted") {
		removeSpooled(path);
		const id = questionIdOf(r.body);
		const sent = { ...record, question_id: id, body: id ? null : body };
		saveRecord(d.home, sent);
		return { kind: "sent", record: sent, privateKey: k.key };
	}
	if (r.result === "rejected") {
		setAside(d, { eventId: event.event_id, path, entry: null });
		removeRecord(d.home, record.event_id);
		return { kind: "refused", message: refusal(r) };
	}
	if (r.result === "unexpected")
		return {
			kind: "refused",
			message: `Musterward answered ${r.status}, not 202, so this is probably not the ingest service. Check MW_INGEST_ORIGIN. The question stays in the spool.`,
		};
	logCall(d.home, d.now(), {
		command: "ask",
		outcome: "spooled",
		event_id: event.event_id,
	});
	return { kind: "spooled", record };
}

/**
 * A question still waiting for its id (it was in the spool) is sent again:
 * the same event id and body give the same question, so this is safe
 * whether or not a flush already sent it. One short attempt.
 */
async function resend(
	d: Deps,
	r: QuestionRecord,
	c: Connection,
	privateKey: KeyObject,
): Promise<void> {
	if (r.question_id || !r.body) return;
	const res = await deliver(
		d,
		{ ...SESSION_POLICY, command: "answers" },
		{
			url: c.url,
			keyId: r.key_id,
			privateKey,
			eventId: r.event_id,
			body: r.body,
			summary: "Sent a question for the owner to Musterward",
			logged: {
				event_id: r.event_id,
				kind: "agent.question",
				workstream: r.workstream,
			},
		},
	);
	const spooled = join(spoolDir(d.home), `${r.event_id}.json`);
	if (res.result === "accepted") {
		if (existsSync(spooled)) removeSpooled(spooled);
		const id = questionIdOf(res.body);
		if (id) {
			r.question_id = id;
			r.body = null;
			saveRecord(d.home, r);
		}
	} else if (res.result === "rejected") {
		if (existsSync(spooled))
			setAside(d, { eventId: r.event_id, path: spooled, entry: null });
		removeRecord(d.home, r.event_id);
	}
}

/** A question as the activity log shows it: ids, no text. */
function loggedQuestion(e: {
	event_id: string;
	kind: string;
	workstream: string;
	data: { options: unknown[]; urgency?: string; wait_minutes?: number };
}) {
	return {
		event_id: e.event_id,
		kind: e.kind,
		workstream: e.workstream,
		options: e.data.options.length,
		...(e.data.urgency ? { urgency: e.data.urgency } : {}),
		...(e.data.wait_minutes ? { wait_minutes: e.data.wait_minutes } : {}),
	};
}

/** One option of `--option "Label=Description"`. */
function parseOption(s: string): { label: string; description: string } {
	const eq = s.indexOf("=");
	return eq === -1
		? { label: s.trim(), description: "" }
		: { label: s.slice(0, eq).trim(), description: s.slice(eq + 1).trim() };
}

/** --recommend and --safe: an option's number (1 to 4) or its label. */
function optionIndex(v: string, labels: string[]): number {
	if (/^[1-4]$/.test(v.trim())) {
		const n = Number(v.trim()) - 1;
		return n < labels.length ? n : -1;
	}
	const want = v.trim().toLowerCase();
	return labels.findIndex((l) => l.toLowerCase() === want);
}

/** How the record matches the session a hook names. */
export function forSession(
	r: QuestionRecord,
	session: string | undefined,
	workstream: string | undefined,
): boolean {
	if (r.session) return session !== undefined && r.session === session;
	// Asked from a shell (no session id): it belongs to the branch.
	return workstream !== undefined && r.workstream === workstream;
}

/** Hands over each answered record once; returns those this call gives. */
function handOver(
	d: Deps,
	records: QuestionRecord[],
	outcomes: Map<string, Outcome>,
): Array<{
	record: QuestionRecord;
	answer: NonNullable<QuestionRecord["answer"]>;
}> {
	const given: Array<{
		record: QuestionRecord;
		answer: NonNullable<QuestionRecord["answer"]>;
	}> = [];
	for (const r of records) {
		const o = outcomes.get(r.event_id);
		if (o?.kind !== "answered" || !r.question_id) continue;
		const mine = claimUsed(d.home, r.question_id, d.now());
		removeRecord(d.home, r.event_id);
		if (mine) {
			given.push({ record: r, answer: o.answer });
			d.activity?.record("state", "Gave the owner's answer to the agent", {
				question_id: r.question_id,
			});
		}
	}
	return given;
}

function waitingLine(
	r: QuestionRecord,
	nowMs: number,
	timeZone: string,
): string {
	return r.question_id
		? `Asked the owner on Musterward (question ${shortId(r.question_id)}, answer by ${localTime(r.expires_at, nowMs, timeZone)}). Not answered yet. Carry on with work that does not depend on the answer, or end your turn; pick it up later with: mw-push answers`
		: `Musterward could not be reached, so the question is saved on this computer and sent with the next mw-push spool --flush or mw-push answers. It is not answered yet: carry on with work that does not depend on the answer, or end your turn; pick it up later with: mw-push answers`;
}

function closedLine(r: QuestionRecord, o: Outcome): string {
	const id = shortId(r.question_id);
	if (o.kind !== "closed") return `Question ${id} is not answered.`;
	const why =
		o.state === "expired"
			? "ended without an answer"
			: o.state === "withdrawn"
				? `was withdrawn${o.reason ? ` (${o.reason.replace(/_/g, " ")})` : ""}`
				: o.state === "collected"
					? "was answered, but the answer was already collected and is no longer shown"
					: "is not known to Musterward";
	return `Question ${id} ${why}. No answer will come: do not take any option that is hard to undo.`;
}

/**
 * Prints the outcome of `ask` or `answers` and returns the exit code: 0
 * when this call gave an answer, 3 while any is still open, 4 when none
 * will come.
 */
function finish(
	d: Deps,
	records: QuestionRecord[],
	outcomes: Map<string, Outcome>,
	o: { json: boolean; single: boolean },
): number {
	const now = d.now();
	const given = handOver(d, records, outcomes);
	// An answer comes first: a request for more context waits for the next call.
	const asked = given.length > 0 ? [] : tellContext(d, records, outcomes);
	const open = records.filter((r) => {
		const k = outcomes.get(r.event_id)?.kind;
		return k === "open" || (k === "context" && given.length > 0);
	});
	const closed = records.filter((r) => {
		const k = outcomes.get(r.event_id)?.kind;
		return (
			k === "closed" || (k === "answered" && !given.some((g) => g.record === r))
		);
	});
	if (o.json) {
		const waiting = open.map((r) => ({
			state: "open",
			question_id: r.question_id,
			expires_at: r.expires_at,
			sent: r.question_id !== null,
		}));
		const ended = closed.map((r) => {
			const oc = outcomes.get(r.event_id);
			return {
				state: oc?.kind === "closed" ? oc.state : "already_given",
				question_id: r.question_id,
				reason: oc?.kind === "closed" ? oc.reason : null,
			};
		});
		const answers = given.map((g) => answerJson(g.record, g.answer));
		const context = asked.map((a) => contextJson(a.record, a.request));
		if (o.single)
			d.out(
				JSON.stringify(
					answers[0] ?? context[0] ?? waiting[0] ?? ended[0] ?? {},
				),
			);
		else
			d.out(
				JSON.stringify({
					answers,
					waiting,
					ended,
					context_requested: context,
				}),
			);
	} else if (given.length > 0) d.out(blocksOf(d, given));
	else if (asked.length > 0)
		d.out(asked.map((a) => contextBlock(a.record, a.request)).join("\n\n"));
	if (given.length > 0) return 0;
	for (const r of closed) {
		const oc = outcomes.get(r.event_id);
		d.err(
			oc?.kind === "answered"
				? `Question ${shortId(r.question_id)}: the answer was already given to the agent.`
				: closedLine(r, oc ?? { kind: "open" }),
		);
	}
	for (const r of open) d.err(waitingLine(r, now, timeZoneOf(d)));
	if (asked.length > 0) return 5;
	return open.length > 0 ? 3 : 4;
}

/**
 * The requests for more context in `outcomes`, each marked as handed over
 * on its record (a hook then does not give it again); returns them.
 */
function tellContext(
	d: Deps,
	records: QuestionRecord[],
	outcomes: Map<string, Outcome>,
): Array<{ record: QuestionRecord; request: ContextRequest }> {
	const told: Array<{ record: QuestionRecord; request: ContextRequest }> = [];
	for (const r of records) {
		const o = outcomes.get(r.event_id);
		if (o?.kind !== "context") continue;
		if (r.context_told !== o.request.id) {
			r.context = o.request;
			r.context_told = o.request.id;
			saveRecord(d.home, r);
			d.activity?.record(
				"state",
				"Gave the owner's request for more context to the agent",
				{ question_id: r.question_id },
			);
		}
		told.push({ record: r, request: o.request });
	}
	return told;
}

/** mw-push ask: see ASK_USAGE and the exit codes above. */
export async function cmdAsk(argv: string[], d: Deps): Promise<number> {
	const start = d.now();
	const p = parseArgs(
		argv,
		[
			"question",
			"problem",
			"background",
			"impact",
			"if-left",
			"positive",
			"if-fixed",
			"negative",
			"reply",
			"context",
			"recommend",
			"safe",
			"wait",
			"expires",
			"workstream",
			"repository",
			"tool",
			"session",
			"key-id",
			"label",
			"hook",
		],
		["blocking", "json", "answered-here"],
	);
	const problem = (text: string) => {
		d.err(text);
		d.err(ASK_USAGE);
		return 1;
	};
	if (typeof p === "string") return problem(p);
	const v = (k: string) => p.values.get(k);
	if (v("hook") !== undefined) {
		if (v("hook") !== "claude-code")
			return problem("--hook for ask must be claude-code");
		try {
			return p.flags.has("answered-here")
				? await answeredHere(d, v)
				: await claudeAskHook(d, v);
		} catch {
			// A hook never stands in the way: Claude asks in its own window.
			return 0;
		}
	}
	if (p.flags.has("answered-here"))
		return problem("--answered-here is for --hook claude-code");
	if (v("reply") !== undefined || v("context") !== undefined) {
		if (v("reply") === undefined)
			return problem(
				"Name the question or the owner's request you reply to with --reply <id>",
			);
		if (v("context") === undefined)
			return problem(
				'Say what the owner needs to know with --context "<text>"',
			);
		const extra = [...p.values.keys()].find((k) => !REPLY_NAMES.includes(k));
		if (extra !== undefined || p.options.length > 0 || p.flags.size > 0)
			return problem(
				"--reply is used with --context alone (and --workstream, --tool or --session for a workstream's request)",
			);
		return cmdReply(d, v);
	}
	// The plain-English names and the old ones.
	for (const [plain, old] of ALIASES)
		if (v(plain) !== undefined && v(old) !== undefined)
			return problem(
				`--${plain} and --${old} are the same thing, given twice: use one of them`,
			);
	const said = (plain: string, old: string) => {
		const t = v(plain) ?? v(old);
		return t !== undefined && cleanText(t).trim() !== "" ? t : undefined;
	};
	const prompt = v("question");
	const why = said("background", "problem");
	const impact = said("if-left", "impact");
	const positive = said("if-fixed", "positive");
	if (!prompt) return problem("Say what to ask with --question");
	if (!why)
		return problem(
			"Say what the owner needs to know to decide with --background (or --problem)",
		);
	if (!impact)
		return problem(
			"Say what happens if we leave it with --if-left (or --impact)",
		);
	if (!positive)
		return problem("Say what fixing it gains with --if-fixed (or --positive)");
	if (p.options.length !== 3)
		return problem(
			'Give exactly three choices, each with --option "Label=Description", and mark one with --recommend; Musterward adds Other for the owner\'s own words',
		);
	const opts = p.options.map(parseOption);
	if (opts.some((o) => cleanText(o.description).trim() === ""))
		return problem(
			'Give every option a description after "=": --option "Label=Description"',
		);
	const labels = opts.map((o) => o.label);
	const rec = v("recommend");
	if (rec === undefined)
		return problem(
			"Mark the option you recommend with --recommend <number or label>",
		);
	const ri = optionIndex(rec, labels);
	if (ri === -1)
		return problem(
			"--recommend must name one of the options, by number or label",
		);
	let safe: string | undefined;
	if (v("safe") !== undefined) {
		const si = optionIndex(v("safe") as string, labels);
		if (si === -1)
			return problem("--safe must name one of the options, by number or label");
		safe = OPTION_KEYS[si];
	}
	const waitMs = parseDuration(v("wait") ?? "9m");
	if (waitMs === null || waitMs > MAX_WAIT_MS)
		return problem(
			"--wait must be a time such as 45s, 9m or 2h (0 to send and not wait)",
		);
	let waitMinutes: number | undefined;
	if (v("expires") !== undefined) {
		const ms = parseDuration(v("expires") as string);
		const m = ms === null ? 0 : Math.ceil(ms / 60_000);
		if (m < 5 || m > 4320)
			return problem(
				"--expires must be from 5 minutes to 72 hours, such as 30m or 8h",
			);
		waitMinutes = m;
	}
	const tool = v("tool") ?? "cli";
	if (!(ASKING_TOOLS as readonly string[]).includes(tool))
		return problem("--tool must be claude-code, codex or cli");
	const c = connection(d, v);
	if ("problem" in c) return problem(c.problem);
	const workstream = await workstreamOf(d, v("workstream"));
	if (workstream === undefined)
		return problem(
			"No workstream: pass --workstream, set MW_WORKSTREAM, or run inside a git branch",
		);
	if (!SLUG.test(workstream))
		return problem(
			"The workstream must be lowercase letters, digits and hyphens, as on the board",
		);
	const repository = await repositoryOf(d, v("repository"));
	if (repository === false)
		return problem(
			"--repository must be a remote address such as host/owner/name, not a folder that is here",
		);
	const now = d.now();
	const options: QuestionOption[] = opts.map((o, i) => ({
		key: OPTION_KEYS[i] as QuestionOption["key"],
		label: o.label,
		description: o.description,
		recommended: i === ri,
	}));
	const sent = await sendQuestion(
		d,
		{
			event_id: uuidv7(now),
			occurred_at: isoSeconds(now),
			kind: "agent.question",
			workstream,
			source: { tool, session: v("session") ?? "" },
			...(repository ? { repository } : {}),
			data: {
				prompt,
				problem: why,
				impact,
				positive,
				...(v("negative") !== undefined ? { negative: v("negative") } : {}),
				options,
				...(safe ? { safe_option: safe } : {}),
				...(p.flags.has("blocking") ? { urgency: "blocking" } : {}),
				...(waitMinutes !== undefined ? { wait_minutes: waitMinutes } : {}),
			},
		},
		{ ...c, start, policy: ASK_POLICY },
	);
	const json = p.flags.has("json");
	if (sent.kind === "refused") {
		d.err(sent.message);
		return 1;
	}
	const outcomes = new Map<string, Outcome>([
		[sent.record.event_id, { kind: "open" }],
	]);
	if (sent.kind === "sent" && sent.record.question_id && waitMs > 0) {
		const got = await waitForAnswers(d, [sent.record], {
			origin: c.url,
			privateKey: sent.privateKey,
			deadlineMs: d.now() + waitMs,
			readFirst: false,
			until: "any",
			command: "ask",
		});
		for (const [k, o] of got) outcomes.set(k, o);
	}
	return finish(d, [sent.record], outcomes, { json, single: true });
}

/** What a hook was given, read once: the session, folder and event. */
type HookIn = {
	session?: string;
	cwd?: string;
	event?: string;
	raw: Record<string, unknown> | null;
};

async function readHook(d: Deps): Promise<HookIn> {
	const text = (await d.hookInput?.()) ?? "";
	const base = parseHookInput(text);
	let raw: Record<string, unknown> | null = null;
	try {
		const j = JSON.parse(text) as unknown;
		if (typeof j === "object" && j !== null && !Array.isArray(j))
			raw = j as Record<string, unknown>;
	} catch {
		// No input.
	}
	const event =
		typeof raw?.hook_event_name === "string" &&
		/^[A-Za-z]{1,40}$/.test(raw.hook_event_name)
			? raw.hook_event_name
			: undefined;
	return { ...base, ...(event ? { event } : {}), raw };
}

/** mw-push answers: see ANSWERS_USAGE and the exit codes above. */
export async function cmdAnswers(argv: string[], d: Deps): Promise<number> {
	const p = parseArgs(
		argv,
		["question", "wait", "hook", "key-id", "label", "workstream", "session"],
		["json"],
	);
	const problem = (text: string) => {
		d.err(text);
		d.err(ANSWERS_USAGE);
		return 1;
	};
	if (typeof p === "string") return problem(p);
	const v = (k: string) => p.values.get(k);
	const hook = v("hook");
	if (hook !== undefined && hook !== "claude-code" && hook !== "codex")
		return problem("--hook must be claude-code or codex");
	const waitMs = parseDuration(v("wait") ?? "9m");
	if (waitMs === null || waitMs > MAX_WAIT_MS)
		return problem(
			"--wait must be a time such as 45s, 9m or 2h (0 to look once)",
		);
	if (hook) {
		try {
			return await answersHook(d, v, hook, Math.min(waitMs, ASK_WAIT_MS));
		} catch {
			return 0;
		}
	}
	const c = connection(d, v);
	if ("problem" in c) return problem(c.problem);
	const now = d.now();
	let records = listRecords(d.home, now).filter((r) => askedAt(d, r, c));
	const q = v("question");
	if (q !== undefined) {
		const want = q.trim().toLowerCase();
		records = records.filter(
			(r) =>
				r.question_id === want ||
				r.event_id === want ||
				(/^[0-9a-f]{4}$/.test(want) && r.question_id?.endsWith(want)),
		);
	}
	if (v("session") !== undefined)
		records = records.filter((r) => r.session === v("session"));
	if (v("workstream") !== undefined)
		records = records.filter((r) => r.workstream === v("workstream"));
	for (const r of records)
		if (r.question_id && isUsed(d.home, r.question_id))
			removeRecord(d.home, r.event_id);
	records = records.filter(
		(r) => !(r.question_id && isUsed(d.home, r.question_id)),
	);
	if (records.length === 0) {
		if (p.flags.has("json"))
			d.out(JSON.stringify({ answers: [], waiting: [], ended: [] }));
		d.err(
			q === undefined
				? "No questions from this computer are waiting for an answer."
				: "That question is not waiting for an answer on this computer.",
		);
		return 4;
	}
	const outcomes = await collect(d, records, c, {
		deadlineMs: d.now() + waitMs,
		command: "answers",
	});
	return finish(d, records, outcomes, {
		json: p.flags.has("json"),
		single: false,
	});
}

/** Sends any still in the spool, then waits for the first answer. */
async function collect(
	d: Deps,
	records: QuestionRecord[],
	c: Connection,
	o: {
		deadlineMs: number;
		command: "answers" | "check";
		onlyUntold?: boolean;
	},
): Promise<Map<string, Outcome>> {
	const onlyUntold = o.onlyUntold ?? false;
	const open = new Map<string, Outcome>(
		records.map((r) => [r.event_id, outcomeOf(r, onlyUntold)]),
	);
	if (records.every((r) => r.answer)) return open;
	const k = await loadKey(d, c.label);
	if (!k.ok) {
		d.err(keyProblem(c.label, k.reason));
		return open;
	}
	for (const r of records) await resend(d, r, c, k.key);
	return waitForAnswers(d, records, {
		origin: c.url,
		privateKey: k.key,
		deadlineMs: o.deadlineMs,
		readFirst: true,
		until: "any",
		command: o.command,
		onlyUntold,
	});
}

/** The hook's own text for the answers this call gives. */
function blocksOf(d: Deps, given: ReturnType<typeof handOver>): string {
	const now = d.now();
	const zone = timeZoneOf(d);
	return given
		.map((g) => answerBlock(g.record, g.answer, now, zone))
		.join("\n\n");
}

/**
 * mw-push answers --hook codex|claude-code: from a Stop hook, waits up to
 * 9 minutes when this session has a question open and, when the owner
 * answers, continues the session with it (`decision: block`). From a
 * prompt or tool hook, adds the answer as context. Otherwise says nothing.
 */
async function answersHook(
	d: Deps,
	v: (k: string) => string | undefined,
	hook: "claude-code" | "codex",
	waitMs: number,
): Promise<number> {
	const start = d.now();
	if (!anyQuestions(d.home)) return 0;
	const c = connection(d, v);
	if ("problem" in c) return 0;
	const h = await readHook(d);
	const workstream = await workstreamOf(d, v("workstream"), h.cwd);
	const session = v("session") ?? h.session;
	const records = listRecords(d.home, start).filter(
		(r) =>
			askedAt(d, r, c) &&
			forSession(r, session, workstream) &&
			!(r.question_id && isUsed(d.home, r.question_id)),
	);
	if (records.length === 0) return 0;
	const event = h.event ?? (hook === "codex" ? "Stop" : undefined);
	const stopping = event === "Stop" || event === "SubagentStop";
	const outcomes = await collect(d, records, c, {
		// Under the hook's own 600-second limit.
		deadlineMs: start + (stopping ? waitMs : 0),
		command: "answers",
		onlyUntold: true,
	});
	const given = handOver(d, records, outcomes);
	const asked = given.length > 0 ? [] : tellContext(d, records, outcomes);
	if (given.length === 0 && asked.length === 0) return 0;
	const text =
		given.length > 0
			? blocksOf(d, given)
			: asked.map((a) => contextBlock(a.record, a.request)).join("\n\n");
	if (stopping) d.out(JSON.stringify({ decision: "block", reason: text }));
	else if (event)
		d.out(
			JSON.stringify({
				hookSpecificOutput: { hookEventName: event, additionalContext: text },
			}),
		);
	return 0;
}

/**
 * The requests of one `check`. One given up at its time limit can keep the
 * program alive past the hook's 10 seconds (a name lookup cannot be stopped,
 * not even by process.exit), and the tool then throws away what was printed.
 * So once one has hung, nothing is claimed or printed: the next check, which
 * asks nothing for 30 seconds, gives it.
 */
type Asked = { answered: boolean; hung: boolean };

/**
 * For `mw-push check` in a hook: when this session has an answer it has
 * not been given, or a request for more context it has not been told, or
 * the owner wrote to this workstream's agent on Musterward (messages.ts),
 * prints the hook's JSON with all of it as one additionalContext. Only
 * questions this computer's record lists for the session are read, at
 * most every 30 seconds each, with a short limit. Before a prompt, and never
 * before a tool, the owner's briefs for this work come first when the
 * session has not had them (briefs.ts). Never throws.
 */
export async function answersForCheck(
	d: Deps,
	o: {
		keyId: string;
		url: URL;
		workstream: string;
		repository: string | null;
		/** When the hook began. */
		startedMs: number;
		/** The pause check has just had no clear answer. */
		away: boolean;
		asked: Asked;
		loadKey: () => Promise<KeyObject | null>;
	},
): Promise<void> {
	try {
		const questions = anyQuestions(d.home);
		const h = await readHook(d);
		if (h.event !== "UserPromptSubmit" && h.event !== "PreToolUse") return;
		// The briefs before anything is claimed: asking for them can take
		// seconds, and a hook stopped then must not have marked an answer or a
		// message as given that nobody saw.
		const brief =
			h.event === "UserPromptSubmit" && h.session
				? await briefsForSession(d, {
						...o,
						origin: o.url,
						session: h.session,
					}).catch(() => null)
				: null;
		const texts = questions ? await questionsForCheck(d, o, h) : [];
		if (o.asked.hung) return;
		try {
			for (const m of claimMessages(d.home, d.now(), o))
				texts.push(messageText(m, d.now(), timeZoneOf(d)));
		} catch {
			// A message not read now is read with the next check.
		}
		// Read first by the agent: the rest is about work it stands over.
		const words = brief?.say(texts);
		if (words) texts.unshift(words);
		if (texts.length > 0)
			d.out(
				JSON.stringify({
					hookSpecificOutput: {
						hookEventName: h.event,
						additionalContext: texts.join("\n\n"),
					},
				}),
			);
		// Nobody was reading: the briefs are given again.
		if (texts.length > 0 && d.flushed && !(await d.flushed())) return;
		// With words out, a first request that hangs would lose them.
		await brief?.after(texts.length === 0 || o.asked.answered);
	} catch {
		// Questions never get in the way of the check.
	}
}

/** `check` starts no read of a question once its hook has run this long. */
const READ_UNTIL_MS = 6_000;

/** The answers and requests for more context `check` gives this session. */
async function questionsForCheck(
	d: Deps,
	o: {
		keyId: string;
		url: URL;
		workstream: string;
		startedMs: number;
		asked: Asked;
		loadKey: () => Promise<KeyObject | null>;
	},
	h: HookIn,
): Promise<string[]> {
	try {
		const now = d.now();
		const records = listRecords(d.home, now).filter(
			(r) =>
				askedAt(d, r, o) &&
				r.question_id !== null &&
				forSession(r, h.session, o.workstream) &&
				!isUsed(d.home, r.question_id) &&
				// The hook that asked is still waiting for it.
				!(r.tool_use_id && now - Date.parse(r.asked_at) < HOOK_OWNS_MS),
		);
		if (records.length === 0) return [];
		const outcomes = new Map<string, Outcome>();
		let key: KeyObject | null | undefined;
		for (const r of records.slice(0, 3)) {
			const before = outcomeOf(r, true);
			if (before.kind !== "open") {
				outcomes.set(r.event_id, before);
				continue;
			}
			if (
				r.checked_at !== undefined &&
				now - r.checked_at < CHECK_READ_EVERY_MS
			)
				continue;
			key ??= await o.loadKey();
			// The hook has 10 seconds in all; the rest wait for the next check.
			if (!key || d.now() - o.startedMs > READ_UNTIL_MS) break;
			const res = await readQuestion(d, {
				origin: o.url,
				keyId: r.key_id,
				privateKey: key,
				questionId: r.question_id as string,
				timeoutMs: Math.min(READ_TIMEOUT_MS, 2_000),
				command: "check",
			});
			r.checked_at = d.now();
			if (res.kind === "answered") {
				r.answer = res.answer;
				outcomes.set(r.event_id, { kind: "answered", answer: res.answer });
			}
			if (res.kind === "open" && res.context) {
				if (r.context?.id !== res.context.id) r.context = res.context;
				outcomes.set(r.event_id, outcomeOf(r, true));
			}
			if (
				res.kind === "closed" ||
				res.kind === "not_found" ||
				res.kind === "collected"
			)
				removeRecord(d.home, r.event_id);
			else saveRecord(d.home, r);
		}
		if (o.asked.hung) return [];
		const given = handOver(d, records, outcomes);
		const asked = given.length > 0 ? [] : tellContext(d, records, outcomes);
		const texts: string[] = [];
		if (given.length > 0) texts.push(blocksOf(d, given));
		for (const a of asked) texts.push(contextBlock(a.record, a.request));
		return texts;
	} catch {
		return [];
	}
}

type AskQuestion = {
	question: string;
	header?: string;
	options: Array<{ label: string; description?: string }>;
	multiSelect?: boolean;
};

/** Claude Code's AskUserQuestion input, as far as it can be used, or null. */
export function parseAskInput(raw: Record<string, unknown> | null): {
	toolUseId?: string;
	toolInput: Record<string, unknown>;
	questions: AskQuestion[];
} | null {
	if (!raw) return null;
	if (raw.tool_name !== undefined && raw.tool_name !== "AskUserQuestion")
		return null;
	const input = raw.tool_input;
	if (typeof input !== "object" || input === null || Array.isArray(input))
		return null;
	const qs = (input as Record<string, unknown>).questions;
	if (!Array.isArray(qs) || qs.length < 1 || qs.length > 4) return null;
	const questions: AskQuestion[] = [];
	for (const q of qs) {
		if (typeof q !== "object" || q === null) return null;
		const o = q as Record<string, unknown>;
		if (typeof o.question !== "string") return null;
		if (
			!Array.isArray(o.options) ||
			o.options.length < 2 ||
			o.options.length > 4
		)
			return null;
		const options: AskQuestion["options"] = [];
		for (const op of o.options) {
			if (typeof op !== "object" || op === null) return null;
			const x = op as Record<string, unknown>;
			if (typeof x.label !== "string") return null;
			options.push({
				label: x.label,
				...(typeof x.description === "string"
					? { description: x.description }
					: {}),
			});
		}
		questions.push({
			question: o.question,
			...(typeof o.header === "string" ? { header: o.header } : {}),
			options,
			...(typeof o.multiSelect === "boolean"
				? { multiSelect: o.multiSelect }
				: {}),
		});
	}
	const id = raw.tool_use_id;
	return {
		...(typeof id === "string" && TOOL_USE_ID.test(id)
			? { toolUseId: id }
			: {}),
		toolInput: input as Record<string, unknown>,
		questions,
	};
}

const RECOMMENDED = /\s*\(recommended\)\s*$/i;

/** What the hook says for the two fields Claude's question tool has no room for. */
export const HOOK_IMPACT =
	"The agent has stopped and waits for your answer before it carries on.";
export const HOOK_POSITIVE = "The agent carries on with the option you choose.";

/** The reason the hook gives Claude for a question with fewer than three options. */
export const THREE_OPTIONS_REASON =
	'Musterward needs exactly three options for each question, one of them marked "(Recommended)" at the end of its label. Ask again with a third option of your own; Musterward never makes one up.';

const optionLabel = (label: string) =>
	fit(label.replace(RECOMMENDED, ""), 80) || fit(label, 80);

/**
 * Which of a question's options are sent (always three, so the owner has a
 * real choice that is still quick to read): the
 * recommended one (labelled "(Recommended)", else the first) and the first
 * two of the others, in the order the agent gave them, which is its order
 * of preference. Returns their indexes in the order given.
 */
export function keptOptions(q: AskQuestion): number[] {
	const found = q.options.findIndex((o) => /\(recommended\)/i.test(o.label));
	const rec = found === -1 ? 0 : found;
	const others = q.options
		.map((_, i) => i)
		.filter((i) => i !== rec)
		.slice(0, 2);
	return [rec, ...others].sort((a, b) => a - b);
}

/**
 * One AskUserQuestion question as Musterward's question: the prompt is the question; the background is the
 * header, then the question, since the tool has no field of its own for
 * it, then "Also considered:" with any option left out; "if we leave it"
 * and "if we fix it" say what the hook does; three options keep their
 * label (without "(Recommended)") and description (keptOptions).
 */
export function questionData(q: AskQuestion): Record<string, unknown> {
	const found = q.options.findIndex((o) => /\(recommended\)/i.test(o.label));
	const rec = found === -1 ? 0 : found;
	const kept = keptOptions(q);
	const prompt = fit(q.question, 300);
	const header = q.header ? fit(q.header, 60) : "";
	const base = header ? `${header}: ${q.question}` : q.question;
	const dropped = q.options
		.filter((_, i) => !kept.includes(i))
		.map((o) => optionLabel(o.label));
	const also =
		dropped.length > 0
			? ` ${fit(`Also considered: ${dropped.join(", ")}`, 299)}.`
			: "";
	return {
		prompt,
		problem: `${fit(base, 600 - also.length)}${also}`,
		impact: HOOK_IMPACT,
		positive: HOOK_POSITIVE,
		options: kept.map((k, i) => {
			const o = q.options[k] as AskQuestion["options"][number];
			return {
				key: OPTION_KEYS[i],
				label: optionLabel(o.label),
				description: fit(o.description ?? "", 200),
				recommended: k === rec,
			};
		}),
		urgency: "blocking",
	};
}

/**
 * mw-push ask --hook claude-code (PreToolUse, matcher AskUserQuestion):
 * asks the owner on Musterward instead of in Claude's window, waits up to
 * 45 seconds and either answers the tool (allow, with `answers`) or tells
 * Claude not to guess (deny). Anything that stops that (questions set to
 * local, not connected, input it cannot use, Musterward away) means no
 * output: Claude asks in its own window as it would without Musterward.
 */
async function claudeAskHook(
	d: Deps,
	v: (k: string) => string | undefined,
): Promise<number> {
	const start = d.now();
	if (readConfig(d.home).questions === "local") return 0;
	const c = connection(d, v);
	if ("problem" in c) return 0;
	const h = await readHook(d);
	const ask = parseAskInput(h.raw);
	if (!ask) return 0;
	const workstream = await workstreamOf(d, v("workstream"), h.cwd);
	if (workstream === undefined || !SLUG.test(workstream)) return 0;
	// Always three options. Musterward never invents one, so
	// the agent is asked to give a third itself; nothing is sent.
	if (ask.questions.some((q) => q.options.length < 3)) {
		d.out(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: THREE_OPTIONS_REASON,
				},
			}),
		);
		return 0;
	}
	const repository = await repositoryOf(d, v("repository"), h.cwd);
	const sent: Array<{ q: AskQuestion; s: Sent }> = [];
	let privateKey: KeyObject | null = null;
	for (const q of ask.questions) {
		const now = d.now();
		const s = await sendQuestion(
			d,
			{
				event_id: uuidv7(now),
				occurred_at: isoSeconds(now),
				kind: "agent.question",
				workstream,
				source: { tool: "claude-code", session: h.session ?? "" },
				...(repository ? { repository } : {}),
				data: questionData(q),
			},
			{
				...c,
				start,
				policy: HOOK_POLICY,
				...(ask.toolUseId ? { tool_use_id: ask.toolUseId } : {}),
			},
		);
		sent.push({ q, s });
		if (s.kind === "sent") privateKey = s.privateKey;
		if (s.kind !== "sent" || !s.record.question_id) break;
	}
	const ok =
		sent.length === ask.questions.length &&
		sent.every((x) => x.s.kind === "sent" && x.s.record.question_id);
	if (!ok || !privateKey) {
		// Not asked on Musterward after all: nothing is left in the spool to
		// reach the owner later; what did reach Musterward is withdrawn by
		// the PostToolUse hook once the person answers here.
		for (const { s } of sent) {
			if (s.kind === "refused") d.err(`mw-push: ${s.message.split("\n")[0]}`);
			if (
				s.kind === "spooled" ||
				(s.kind === "sent" && !s.record.question_id)
			) {
				removeSpooled(join(spoolDir(d.home), `${s.record.event_id}.json`));
				removeRecord(d.home, s.record.event_id);
			}
		}
		return 0;
	}
	const records = sent.map(
		(x) => (x.s as Extract<Sent, { kind: "sent" }>).record,
	);
	const outcomes = await waitForAnswers(d, records, {
		origin: c.url,
		privateKey,
		deadlineMs: start + HOOK_WAIT_MS,
		readFirst: false,
		until: "all",
		command: "ask",
		onlyUntold: true,
	});
	const kinds = records.map((r) => outcomes.get(r.event_id)?.kind);
	if (kinds.some((k) => k === "closed")) return 0;
	if (kinds.every((k) => k === "answered")) {
		const answers: Record<string, string> = {};
		records.forEach((r, i) => {
			const o = outcomes.get(r.event_id);
			const q = sent[i]?.q;
			if (o?.kind !== "answered" || !q) return;
			const a = o.answer;
			const key = OPTION_KEYS.indexOf(a.choice as (typeof OPTION_KEYS)[number]);
			// The option as Claude gave it, before three were kept.
			const at = key === -1 ? undefined : keptOptions(q)[key];
			const label = at === undefined ? undefined : q.options[at]?.label;
			answers[q.question] =
				label === undefined
					? (a.text ?? a.label)
					: a.text
						? `${label}. The owner added, in their own words: "${a.text.replace(/"/g, "'")}"`
						: label;
		});
		for (const r of records)
			if (r.question_id) claimUsed(d.home, r.question_id, d.now());
		for (const r of records) removeRecord(d.home, r.event_id);
		d.activity?.record(
			"state",
			"Gave the owner's answer to Claude Code's question tool",
			{
				question_ids: records.map((r) => r.question_id),
			},
		);
		d.out(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "allow",
					updatedInput: { ...ask.toolInput, answers },
				},
			}),
		);
		return 0;
	}
	const asked = tellContext(d, records, outcomes);
	if (asked.length > 0) {
		d.out(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: asked
						.map((a) => contextBlock(a.record, a.request))
						.join("\n\n"),
				},
			}),
		);
		return 0;
	}
	d.out(
		JSON.stringify({
			hookSpecificOutput: denyOutput(records, d.now(), timeZoneOf(d)),
		}),
	);
	return 0;
}

/** The deny that tells Claude the owner was asked and not to guess. */
export function denyOutput(
	records: QuestionRecord[],
	nowMs: number,
	timeZone: string,
) {
	const ids = records.map((r) => shortId(r.question_id));
	const named =
		ids.length === 1
			? `question ${ids[0]}`
			: `questions ${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;
	const by = localTime(records[0]?.expires_at ?? "", nowMs, timeZone);
	return {
		hookEventName: "PreToolUse",
		permissionDecision: "deny",
		permissionDecisionReason: `Asked the owner on Musterward (${named}, answer by ${by}). Do not guess. Carry on with work that does not depend on this, or stop; the answer will be given to you.`,
	};
}

/**
 * mw-push ask --hook claude-code --answered-here (PostToolUse, matcher
 * AskUserQuestion, async): the question tool ran in Claude's window, so
 * anything this tool call left open on Musterward is withdrawn
 * ("answered at the computer").
 */
async function answeredHere(
	d: Deps,
	v: (k: string) => string | undefined,
): Promise<number> {
	if (!anyQuestions(d.home)) return 0;
	const c = connection(d, v);
	if ("problem" in c) return 0;
	const h = await readHook(d);
	const id = h.raw?.tool_use_id;
	if (typeof id !== "string" || !TOOL_USE_ID.test(id)) return 0;
	const now = d.now();
	const records = listRecords(d.home, now).filter(
		(r) => r.tool_use_id === id && askedAt(d, r, c),
	);
	for (const r of records) {
		removeRecord(d.home, r.event_id);
		if (!r.question_id) {
			removeSpooled(join(spoolDir(d.home), `${r.event_id}.json`));
			continue;
		}
		claimUsed(d.home, r.question_id, now);
		await withdraw(d, c, r, "answered_at_computer");
	}
	return 0;
}

/** Sends a withdrawal like any event: spooled first, one short attempt. */
async function withdraw(
	d: Deps,
	c: Connection,
	r: QuestionRecord,
	reason: WithdrawReason,
): Promise<void> {
	const now = d.now();
	const checked = checkEvent(
		{
			event_id: uuidv7(now),
			occurred_at: isoSeconds(now),
			kind: "agent.question_withdrawn",
			workstream: r.workstream,
			source: { tool: r.tool, session: r.session },
			...(r.repository ? { repository: r.repository } : {}),
			data: { question_id: r.question_id, reason },
		},
		now,
	);
	if (!checked.ok) return;
	const body = JSON.stringify(checked.event);
	const path = writeSpool(d, checked.event.event_id, {
		v: 1,
		key_id: c.keyId,
		label: c.label,
		origin: c.url.origin,
		spooled_at: new Date(now).toISOString(),
		body,
	});
	const k = await loadKey(d, c.label);
	if (!k.ok) return;
	const res = await deliver(
		d,
		{ ...SESSION_POLICY, command: "ask" },
		{
			url: c.url,
			keyId: c.keyId,
			privateKey: k.key,
			eventId: checked.event.event_id,
			body,
			summary: "Withdrew a question answered at the computer",
		},
	);
	if (res.result === "accepted") removeSpooled(path);
	else if (res.result === "rejected")
		setAside(d, { eventId: checked.event.event_id, path, entry: null });
}

const REPLY_REFUSALS: Record<string, string> = {
	not_found:
		"Musterward does not know that request, or it is not this computer's.",
	already_replied: "You have already replied to that request.",
};

/** Takes the request off the records that hold it, once it is replied to. */
function clearContext(d: Deps, requestId: string): void {
	for (const r of listRecords(d.home, d.now()))
		if (r.context?.id === requestId) {
			delete r.context;
			delete r.context_told;
			saveRecord(d.home, r);
		}
}

/**
 * mw-push ask --reply <id> --context <text>: the agent's reply to
 * the owner's request for more context, as an `agent.question_context`
 * event, checked, spooled and sent like any other. <id> is a question this
 * computer asked (its id, its four-character short id or the ask's event
 * id) with a request on record, or a request's own id: from the read, or a
 * workstream's request from the directive, which goes with the workstream
 * named as `ask` names it. Exit 0 sent, 3 kept in the spool, 1 a problem.
 */
async function cmdReply(
	d: Deps,
	v: (k: string) => string | undefined,
): Promise<number> {
	const start = d.now();
	const problem = (text: string) => {
		d.err(text);
		d.err(ASK_USAGE);
		return 1;
	};
	const want = (v("reply") ?? "").trim().toLowerCase();
	const text = cleanText(v("context") ?? "").trim();
	if (text === "" || [...text].length > REPLY_MAX)
		return problem(
			`--context must be 1 to ${REPLY_MAX} characters: what the owner needs to know`,
		);
	const c = connection(d, v);
	if ("problem" in c) return problem(c.problem);
	const now = d.now();
	const records = listRecords(d.home, now).filter((r) => askedAt(d, r, c));
	const record =
		records.find((r) => r.context?.id === want) ??
		records.find(
			(r) =>
				r.question_id === want ||
				r.event_id === want ||
				(/^[0-9a-f]{4}$/.test(want) && r.question_id?.endsWith(want)),
		);
	let envelope: {
		workstream: string;
		source: { tool: string; session: string };
		repository?: string;
	};
	let requestId: string;
	if (record) {
		if (!record.context)
			return problem(
				`The owner has not asked for more context on question ${shortId(record.question_id)}, as far as this computer knows. Pick up a request with: mw-push answers`,
			);
		requestId = record.context.id;
		envelope = {
			workstream: record.workstream,
			source: { tool: record.tool, session: record.session },
			...(record.repository ? { repository: record.repository } : {}),
		};
	} else {
		if (!QUESTION_ID.test(want))
			return problem(
				"--reply must name a question this computer asked (its id or the four characters shown), or the id of the owner's request",
			);
		requestId = want;
		const tool = v("tool") ?? "cli";
		if (!(ASKING_TOOLS as readonly string[]).includes(tool))
			return problem("--tool must be claude-code, codex or cli");
		const workstream = await workstreamOf(d, v("workstream"));
		if (workstream === undefined)
			return problem(
				"No workstream: pass --workstream, set MW_WORKSTREAM, or run inside a git branch",
			);
		if (!SLUG.test(workstream))
			return problem(
				"The workstream must be lowercase letters, digits and hyphens, as on the board",
			);
		const repository = await repositoryOf(d, v("repository"));
		if (repository === false)
			return problem(
				"--repository must be a remote address such as host/owner/name, not a folder that is here",
			);
		envelope = {
			workstream,
			source: { tool, session: v("session") ?? "" },
			...(repository ? { repository } : {}),
		};
	}
	const checked = checkEvent(
		{
			event_id: uuidv7(now),
			occurred_at: isoSeconds(now),
			kind: "agent.question_context",
			...envelope,
			data: { request_id: requestId, context: text },
		},
		now,
	);
	if (!checked.ok) {
		d.err(
			`Not sent. Fix these and try again:\n${checked.problems.map((p) => `  ${p}`).join("\n")}`,
		);
		return 1;
	}
	const event = checked.event;
	const secret = findSecretField(event);
	if (secret) {
		logCall(d.home, now, {
			command: "ask",
			outcome: "refused_locally",
			event_id: event.event_id,
			reason: `secret:${secret.rule}`,
		});
		d.err(
			`Not sent: the ${secret.field} looks like it holds a secret (${secret.rule}). Take it out and try again.`,
		);
		return 1;
	}
	const body = JSON.stringify(event);
	const path = writeSpool(d, event.event_id, {
		v: 1,
		key_id: c.keyId,
		label: c.label,
		origin: c.url.origin,
		spooled_at: new Date(now).toISOString(),
		body,
	});
	const k = await loadKey(d, c.label);
	if (!k.ok) {
		if (k.reason === "unavailable") {
			d.err(
				"The key could not be read just now, so your reply is saved on this computer and sent with the next mw-push spool --flush.",
			);
			return 3;
		}
		removeSpooled(path);
		d.err(keyProblem(c.label, k.reason));
		return 1;
	}
	const r = await deliver(d, ASK_POLICY, {
		url: c.url,
		keyId: c.keyId,
		privateKey: k.key,
		eventId: event.event_id,
		body,
		startMs: start,
		summary: "Sent the agent's reply to the owner's request for more context",
		logged: {
			event_id: event.event_id,
			kind: event.kind,
			workstream: event.workstream,
		},
	});
	if (r.result === "accepted") {
		removeSpooled(path);
		clearContext(d, requestId);
		d.out(
			"Sent your reply to the owner on Musterward. The question stays open; pick up the answer with: mw-push answers",
		);
		return 0;
	}
	if (r.result === "rejected") {
		setAside(d, { eventId: event.event_id, path, entry: null });
		if (r.reason === "already_replied") clearContext(d, requestId);
		const why = r.reason ? REPLY_REFUSALS[r.reason] : undefined;
		d.err(
			why ??
				(r.status !== undefined && r.status >= 300 && r.status < 400
					? `Musterward answered with a redirect (${r.status}), which this client never follows. Check MW_INGEST_ORIGIN.`
					: `Musterward refused the reply (${r.status ?? "no status"}${r.reason && QUESTION_REFUSALS[r.reason] ? `: ${QUESTION_REFUSALS[r.reason]}` : ""}).`),
		);
		return 1;
	}
	if (r.result === "unexpected") {
		d.err(
			`Musterward answered ${r.status}, not 202, so this is probably not the ingest service. Check MW_INGEST_ORIGIN. The reply stays in the spool.`,
		);
		return 1;
	}
	d.err(
		"Musterward could not be reached, so your reply is saved on this computer and sent with the next mw-push spool --flush.",
	);
	return 3;
}

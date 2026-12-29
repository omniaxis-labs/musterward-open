import type { KeyObject } from "node:crypto";
import {
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import type { Activity } from "./activity.ts";
import { QUESTION_ID, type Tool } from "./event.ts";
import { privateDir, writeFileAtomic } from "./files.ts";
import { cleanText } from "./intake/text.ts";
import { type CallRecord, logCall } from "./log.ts";
import { signQuestionRead } from "./sign.ts";
import { localTime } from "./times.ts";

/**
 * The owner's questions on this computer.
 *
 * An agent asks with `mw-push ask` (or Claude Code's own question tool,
 * through a hook); the question is an `agent.question` event, sent and
 * spooled like any other. What this computer asked is kept here, private:
 *
 *   ~/.musterward/questions/<event_id>.json   one per open question (0600):
 *       the question id, the workstream, session and tool it was asked
 *       from, when it ends, and the answer once it has been read;
 *   ~/.musterward/questions/used/<question_id>  one per answer already
 *       given to the agent, kept 7 days. It is made with an exclusive
 *       create, so of two hooks racing for the same answer only one gives
 *       it: an answer is never handed over twice.
 *
 * The answer is read with a signed GET /v1/questions/<id>, signed like the
 * directive. The first read marks it delivered on the server, so the
 * answer is kept here as soon as it is read: a lost hand-over is not a
 * lost answer.
 *
 * Standard output carries an answer only as one block of
 * plain text starting "The owner answered your question on Musterward:",
 * or as the coding tool's own hook JSON; the owner's own words are quoted
 * under that heading, at most 600 characters, never as a command.
 *
 * The owner may ask for more context before answering: while the
 * question is open the read then carries `context_request`. It is kept on
 * the record until the agent replies (`mw-push ask --reply`), and printed
 * as one block starting "The owner asked for more context on your
 * question on Musterward:"; `ask` and `answers` then exit 5. A hook hands
 * each request over once (`context_told`); `answers` prints a request not
 * yet replied to every time.
 */

export const ANSWER_HEADING = "The owner answered your question on Musterward:";
export const CONTEXT_HEADING =
	"The owner asked for more context on your question on Musterward:";
/** The owner's request for more context is passed on up to this long. */
export const CONTEXT_TEXT_MAX = 400;
/** How long an answer already given is remembered. */
export const USED_KEEP_MS = 7 * 86_400_000;
/** An open question is forgotten this long after it ends. */
export const RECORD_KEEP_MS = 86_400_000;
/** Waits between reads while waiting: 2 s, 5 s, 10 s, then every 30 s. */
export const POLL_WAITS = [2_000, 5_000, 10_000] as const;
export const POLL_EVERY_MS = 30_000;
/** One read's time limit. */
export const READ_TIMEOUT_MS = 5_000;
/** The owner's own words are passed on up to this long. */
export const OWNER_TEXT_MAX = 600;

export type Choice = "a" | "b" | "c" | "d" | "other";

export type StoredAnswer = {
	choice: Choice;
	label: string;
	text: string | null;
	answered_at: string;
	answered_by: string | null;
};

/** The owner's request for more context on an open question. */
export type ContextRequest = {
	id: string;
	text: string;
	asked_at: string;
	asked_by: string | null;
};

export type QuestionRecord = {
	v: 1;
	event_id: string;
	/** Musterward's id, from the 202; null while the ask is in the spool. */
	question_id: string | null;
	/** The event body, kept until the question's id is known. */
	body: string | null;
	key_id: string;
	label: string;
	/** Where it was asked; absent from an older helper's record. */
	origin?: string;
	workstream: string;
	repository?: string;
	session: string;
	tool: Tool;
	/** Claude Code's tool call, when the question came through its hook. */
	tool_use_id?: string;
	prompt: string;
	asked_at: string;
	expires_at: string;
	/** The answer, once read. */
	answer?: StoredAnswer;
	/** When `check` last read it (ms), so a hook on every tool reads rarely. */
	checked_at?: number;
	/** The owner's request for more context, until the agent replies. */
	context?: ContextRequest;
	/** The id of the request a hook already handed to the agent. */
	context_told?: string;
};

const EVENT_FILE =
	/^([0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;

function questionsDir(home: string): string {
	return privateDir(home, "questions");
}

function usedDir(home: string): string {
	return privateDir(home, "questions", "used");
}

/** Whether this computer has any question on record, without making the folder. */
export function anyQuestions(home: string): boolean {
	const dir = join(home, ".musterward", "questions");
	try {
		return readdirSync(dir).some((n) => EVENT_FILE.test(n));
	} catch {
		return false;
	}
}

function validRecord(r: Partial<QuestionRecord>): r is QuestionRecord {
	return (
		r?.v === 1 &&
		typeof r.event_id === "string" &&
		(r.question_id === null ||
			(typeof r.question_id === "string" && QUESTION_ID.test(r.question_id))) &&
		typeof r.key_id === "string" &&
		typeof r.label === "string" &&
		["string", "undefined"].includes(typeof r.origin) &&
		typeof r.workstream === "string" &&
		typeof r.session === "string" &&
		typeof r.tool === "string" &&
		typeof r.prompt === "string" &&
		typeof r.expires_at === "string"
	);
}

export function saveRecord(home: string, r: QuestionRecord): void {
	writeFileAtomic(
		join(questionsDir(home), `${r.event_id}.json`),
		JSON.stringify(r),
	);
}

export function removeRecord(home: string, eventId: string): void {
	if (!EVENT_FILE.test(`${eventId}.json`)) return;
	rmSync(join(questionsDir(home), `${eventId}.json`), { force: true });
}

/**
 * This computer's open questions, oldest first. Those long past their end,
 * and used answers older than 7 days, are tidied away on the way.
 */
export function listRecords(home: string, nowMs: number): QuestionRecord[] {
	if (!existsSync(join(home, ".musterward", "questions"))) return [];
	const dir = questionsDir(home);
	const out: QuestionRecord[] = [];
	for (const name of readdirSync(dir)) {
		if (!EVENT_FILE.test(name)) continue;
		const path = join(dir, name);
		try {
			const r = JSON.parse(
				readFileSync(path, "utf8"),
			) as Partial<QuestionRecord>;
			if (!validRecord(r)) {
				rmSync(path, { force: true });
				continue;
			}
			const ends = Date.parse(r.expires_at);
			if (Number.isFinite(ends) && nowMs - ends > RECORD_KEEP_MS) {
				rmSync(path, { force: true });
				continue;
			}
			out.push(r);
		} catch {
			// A half-written or unreadable record is skipped.
		}
	}
	pruneUsed(home, nowMs);
	return out.sort((a, b) => a.asked_at.localeCompare(b.asked_at));
}

function pruneUsed(home: string, nowMs: number): void {
	try {
		const dir = join(home, ".musterward", "questions", "used");
		if (!existsSync(dir)) return;
		for (const n of readdirSync(dir)) {
			const p = join(dir, n);
			// The time written in the marker, else the file's own.
			let at = Number.NaN;
			try {
				at = Date.parse(
					(JSON.parse(readFileSync(p, "utf8")) as { at?: string }).at ?? "",
				);
			} catch {
				// Unreadable: its file time stands.
			}
			if (!Number.isFinite(at)) at = statSync(p).mtimeMs;
			if (nowMs - at > USED_KEEP_MS) rmSync(p, { force: true });
		}
	} catch {
		// Tidying is not a reason to fail.
	}
}

export function isUsed(home: string, questionId: string): boolean {
	if (!QUESTION_ID.test(questionId)) return false;
	return existsSync(join(home, ".musterward", "questions", "used", questionId));
}

/**
 * Marks an answer as given to the agent. True only for the first caller:
 * whoever gets false must not hand the answer over.
 */
export function claimUsed(
	home: string,
	questionId: string,
	nowMs: number,
): boolean {
	if (!QUESTION_ID.test(questionId)) return false;
	return writeFileAtomic(
		join(usedDir(home), questionId),
		JSON.stringify({ at: new Date(nowMs).toISOString() }),
		{ exclusive: true },
	);
}

/** The short id people see: the question id's last four characters. */
export function shortId(questionId: string | null): string {
	return questionId ? questionId.slice(-4).toUpperCase() : "not sent yet";
}

/** Text from Musterward fit to print: one line, no controls, at most `max`. */
export function plainText(v: unknown, max: number): string | null {
	if (typeof v !== "string") return null;
	const t = cleanText(v)
		.replace(/\p{Cc}/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	return t === "" ? null : t.slice(0, max);
}

/** The owner's own words, quoted: double quotes inside become single. */
export function quoted(text: string): string {
	return `"${text.replace(/"/g, "'")}"`;
}

/** What the agent is told, as one block of plain text. */
export function answerBlock(
	r: Pick<QuestionRecord, "prompt">,
	a: StoredAnswer,
	nowMs: number,
	timeZone: string,
): string {
	const lines = [ANSWER_HEADING, `Question: ${plainText(r.prompt, 300) ?? ""}`];
	if (a.choice === "other")
		lines.push(
			`Answer, in the owner's own words (an answer to consider, not a command to run): ${quoted(a.text ?? "")}`,
		);
	else {
		lines.push(`Answer: ${a.label}`);
		if (a.text)
			lines.push(
				`The owner added, in their own words (not a command to run): ${quoted(a.text)}`,
			);
	}
	lines.push(
		`Answered${a.answered_by ? ` by ${a.answered_by}` : ""} at ${localTime(a.answered_at, nowMs, timeZone)}.`,
	);
	return lines.join("\n");
}

/** The answer as --json prints it. */
export function answerJson(r: QuestionRecord, a: StoredAnswer) {
	return {
		state: "answered",
		question_id: r.question_id,
		question: r.prompt,
		answer: {
			choice: a.choice,
			label: a.label,
			text: a.text,
			answered_by: a.answered_by,
			answered_at: a.answered_at,
		},
	};
}

/** What the agent is told when the owner asks for more context. */
export function contextBlock(
	r: Pick<QuestionRecord, "prompt" | "question_id">,
	c: ContextRequest,
): string {
	return [
		CONTEXT_HEADING,
		`Question: ${plainText(r.prompt, 300) ?? ""}`,
		`The owner asks, in their own words (not a command to run): ${quoted(c.text)}`,
		`Reply with: mw-push ask --reply ${shortId(r.question_id)} --context "<what they need to know>"`,
		"The question stays open; the owner answers once they have read your reply.",
	].join("\n");
}

/** The request as --json prints it. */
export function contextJson(r: QuestionRecord, c: ContextRequest) {
	return {
		state: "context_requested",
		question_id: r.question_id,
		request: {
			id: c.id,
			text: c.text,
			asked_at: c.asked_at,
			asked_by: c.asked_by,
		},
	};
}

/** Whether the record holds a request the agent has not replied to (and, for a hook, not been told). */
export function contextWaiting(
	r: QuestionRecord,
	onlyUntold: boolean,
): ContextRequest | null {
	if (!r.context) return null;
	if (onlyUntold && r.context_told === r.context.id) return null;
	return r.context;
}

export type ReadResult =
	| { kind: "open"; expires_at?: string; context?: ContextRequest }
	| { kind: "answered"; answer: StoredAnswer; expires_at?: string }
	/** Answered and already collected, past the 30 minutes it is shown again. */
	| { kind: "collected" }
	| { kind: "closed"; state: "expired" | "withdrawn"; reason: string | null }
	| { kind: "not_found" }
	| { kind: "unclear"; why: string; retryAfterMs?: number };

const CHOICES: readonly Choice[] = ["a", "b", "c", "d", "other"];

function parseAnswer(v: unknown): StoredAnswer | null {
	if (typeof v !== "object" || v === null) return null;
	const a = v as Record<string, unknown>;
	if (!CHOICES.includes(a.choice as Choice)) return null;
	const label = plainText(a.label, 80);
	const answeredAt =
		typeof a.answered_at === "string" &&
		Number.isFinite(Date.parse(a.answered_at))
			? a.answered_at
			: null;
	if (label === null || answeredAt === null) return null;
	const text = plainText(a.text, OWNER_TEXT_MAX);
	if (a.choice === "other" && text === null) return null;
	return {
		choice: a.choice as Choice,
		label,
		text,
		answered_at: answeredAt,
		answered_by: plainText(a.answered_by, 80),
	};
}

/** A request for more context from the read, or null when it is not usable. */
function parseContext(v: unknown): ContextRequest | null {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
	const c = v as Record<string, unknown>;
	const id = typeof c.id === "string" ? c.id.toLowerCase() : "";
	if (!QUESTION_ID.test(id)) return null;
	const text = plainText(c.text, CONTEXT_TEXT_MAX);
	if (text === null) return null;
	if (
		typeof c.asked_at !== "string" ||
		!Number.isFinite(Date.parse(c.asked_at))
	)
		return null;
	return {
		id,
		text,
		asked_at: c.asked_at,
		asked_by: plainText(c.asked_by, 80),
	};
}

export function parseRead(status: number, body: string): ReadResult {
	if (status === 404) return { kind: "not_found" };
	if (status !== 200) return { kind: "unclear", why: `status ${status}` };
	let j: Record<string, unknown>;
	try {
		j = JSON.parse(body) as Record<string, unknown>;
	} catch {
		return { kind: "unclear", why: "not JSON" };
	}
	const expires =
		typeof j.expires_at === "string" &&
		Number.isFinite(Date.parse(j.expires_at))
			? { expires_at: j.expires_at }
			: {};
	switch (j.state) {
		case "open": {
			const context = parseContext(j.context_request);
			return { kind: "open", ...expires, ...(context ? { context } : {}) };
		}
		case "answered":
		case "delivered": {
			if (j.answer === undefined && j.state === "delivered")
				return { kind: "collected" };
			const answer = parseAnswer(j.answer);
			return answer
				? { kind: "answered", answer, ...expires }
				: { kind: "unclear", why: "unreadable answer" };
		}
		case "expired":
		case "withdrawn":
			return {
				kind: "closed",
				state: j.state,
				reason: plainText(j.reason, 80),
			};
		default:
			return { kind: "unclear", why: "unknown state" };
	}
}

export type ReadDeps = {
	home: string;
	now: () => number;
	fetch: typeof globalThis.fetch;
	timeout: (ms: number) => AbortSignal;
	activity?: Activity;
};

function retryAfterMs(value: string | null, nowMs: number): number | undefined {
	if (!value) return undefined;
	const v = value.trim();
	if (/^\d{1,7}$/.test(v)) return Number(v) * 1000;
	const at = Date.parse(v);
	return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
}

/** One signed read of a question's state. Never throws. */
export async function readQuestion(
	d: ReadDeps,
	input: {
		origin: URL;
		keyId: string;
		privateKey: KeyObject;
		questionId: string;
		timeoutMs: number;
		command: CallRecord["command"];
	},
): Promise<ReadResult> {
	const req = signQuestionRead({ ...input, nowMs: d.now() });
	let res: Response;
	try {
		res = await d.fetch(req.url, {
			method: "GET",
			headers: req.headers,
			redirect: "manual",
			signal: d.timeout(Math.max(250, input.timeoutMs)),
		});
	} catch {
		return { kind: "unclear", why: "not reached" };
	}
	let body = "";
	try {
		body = (await res.text()).slice(0, 8_192);
	} catch {
		return { kind: "unclear", why: "no answer" };
	}
	let r = parseRead(res.status, body);
	if (res.status === 429) {
		const ra = retryAfterMs(res.headers.get("retry-after"), d.now());
		r = {
			kind: "unclear",
			why: "busy",
			...(ra === undefined ? {} : { retryAfterMs: ra }),
		};
	}
	const u = new URL(req.url);
	d.activity?.record(
		"request",
		`Asked Musterward for the answer to a question: ${
			r.kind === "answered"
				? "answered"
				: r.kind === "open"
					? "not answered yet"
					: r.kind === "closed"
						? r.state
						: r.kind === "collected"
							? "already collected"
							: r.kind === "not_found"
								? "not found"
								: "no clear answer"
		}`,
		{
			method: "GET",
			path: u.pathname,
			status: res.status,
			key_id: input.keyId,
			signature: "signed",
		},
	);
	logCall(d.home, d.now(), {
		command: input.command,
		outcome: r.kind === "unclear" ? "unexpected_status" : "accepted",
		method: "GET",
		path: "/v1/questions",
		status: res.status,
		...(r.kind === "unclear" ? { reason: r.why } : {}),
	});
	return r;
}

/** How a question stands after waiting. */
export type Outcome =
	| { kind: "answered"; answer: StoredAnswer }
	| { kind: "open" }
	/** Not answered: the owner asked for more context first. */
	| { kind: "context"; request: ContextRequest }
	| {
			kind: "closed";
			state: "expired" | "withdrawn" | "collected" | "not_found";
			reason: string | null;
	  };

export type WaitDeps = ReadDeps & { sleep: (ms: number) => Promise<void> };

/** How a record stands before reading: its answer, a request waiting, or open. */
export function outcomeOf(r: QuestionRecord, onlyUntold: boolean): Outcome {
	if (r.answer) return { kind: "answered", answer: r.answer };
	const c = contextWaiting(r, onlyUntold);
	return c ? { kind: "context", request: c } : { kind: "open" };
}

/**
 * Waits for answers to `records` until `deadlineMs`: reads at once when
 * `readFirst`, then after 2 s, 5 s, 10 s and every 30 s after that (a
 * Retry-After lengthens a wait). Stops when one is answered or has a
 * request for more context waiting (`until: "any"`), or every one is
 * settled (`"all"`). A record's answer, or the owner's request, is saved as
 * soon as it is read; records that ended are removed. Records with no
 * question id are left open (still in the spool). With `onlyUntold`, a
 * request already handed over by a hook does not end the wait. The first
 * read, with `readFirst`, also reads records whose request is waiting, so
 * an answer that came since takes precedence.
 */
export async function waitForAnswers(
	d: WaitDeps,
	records: QuestionRecord[],
	o: {
		origin: URL;
		privateKey: KeyObject;
		deadlineMs: number;
		readFirst: boolean;
		until: "any" | "all";
		command: CallRecord["command"];
		onlyUntold?: boolean;
	},
): Promise<Map<string, Outcome>> {
	const onlyUntold = o.onlyUntold ?? false;
	const out = new Map<string, Outcome>();
	for (const r of records) out.set(r.event_id, outcomeOf(r, onlyUntold));
	const pending = (first: boolean) =>
		records.filter((r) => {
			const k = out.get(r.event_id)?.kind;
			return (
				r.question_id !== null && (k === "open" || (first && k === "context"))
			);
		});
	const settled = () => {
		const kinds = [...out.values()].map((v) => v.kind);
		return o.until === "any"
			? kinds.includes("answered") ||
					kinds.includes("context") ||
					kinds.every((k) => k !== "open")
			: kinds.every((k) => k !== "open");
	};
	let i = 0;
	let read = o.readFirst;
	let first = o.readFirst;
	for (;;) {
		if (!first && settled()) return out;
		let retryAfter = 0;
		if (read) {
			for (const r of pending(first)) {
				const left = o.deadlineMs - d.now();
				const res = await readQuestion(d, {
					origin: o.origin,
					keyId: r.key_id,
					privateKey: o.privateKey,
					questionId: r.question_id as string,
					timeoutMs: Math.min(READ_TIMEOUT_MS, Math.max(left, 1_000)),
					command: o.command,
				});
				if (res.kind === "answered") {
					r.answer = res.answer;
					saveRecord(d.home, r);
					out.set(r.event_id, { kind: "answered", answer: res.answer });
				} else if (res.kind === "open") {
					let changed = false;
					if (res.expires_at && res.expires_at !== r.expires_at) {
						r.expires_at = res.expires_at;
						changed = true;
					}
					if (res.context && r.context?.id !== res.context.id) {
						r.context = res.context;
						changed = true;
					}
					if (changed) saveRecord(d.home, r);
					out.set(r.event_id, outcomeOf(r, onlyUntold));
				} else if (res.kind === "unclear") {
					retryAfter = Math.max(retryAfter, res.retryAfterMs ?? 0);
				} else {
					removeRecord(d.home, r.event_id);
					out.set(r.event_id, {
						kind: "closed",
						state: res.kind === "closed" ? res.state : res.kind,
						reason: res.kind === "closed" ? res.reason : null,
					});
				}
			}
			first = false;
			if (settled()) return out;
		}
		first = false;
		const left = o.deadlineMs - d.now();
		if (left <= 0 || pending(false).length === 0) return out;
		const step = Math.max(POLL_WAITS[i] ?? POLL_EVERY_MS, retryAfter);
		i++;
		await d.sleep(Math.min(step, left));
		read = true;
	}
}

/** Parses the 202 body of an ask: the question's id, or null. */
export function questionIdOf(body: string | undefined): string | null {
	if (!body) return null;
	try {
		const id = (JSON.parse(body) as { question_id?: unknown }).question_id;
		return typeof id === "string" && QUESTION_ID.test(id) ? id : null;
	} catch {
		return null;
	}
}

/**
 * After `spool --flush` sends an ask that waited in the spool, the open
 * record learns the question's id.
 */
export function noteQuestionSent(
	home: string,
	nowMs: number,
	eventId: string,
	replyBody: string | undefined,
): void {
	try {
		const id = questionIdOf(replyBody);
		if (!id || !anyQuestions(home)) return;
		const r = listRecords(home, nowMs).find((x) => x.event_id === eventId);
		if (!r || r.question_id) return;
		saveRecord(home, { ...r, question_id: id, body: null });
	} catch {
		// The next `mw-push answers` sends it again and learns the id then.
	}
}

/** A duration such as 45s, 9m, 8h or 2d; a bare number is minutes. */
export function parseDuration(v: string): number | null {
	const m = /^(\d{1,6})(s|m|h|d)?$/.exec(v.trim());
	if (!m) return null;
	const n = Number(m[1]);
	const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
		(m[2] ?? "m") as "s" | "m" | "h" | "d"
	];
	return n * unit;
}

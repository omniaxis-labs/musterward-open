import { createHash, type KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Activity } from "./activity.ts";
import { privateDir, writeFileAtomic } from "./files.ts";
import { logCall } from "./log.ts";
import { type Message, parseMessages, saveMessages } from "./messages.ts";
import { signDirective } from "./sign.ts";

/**
 * mw-push check: asks Musterward whether the agent on this key should carry
 * on with a workstream, by the owner's priority order. It is made to run
 * inside a coding tool's blocking hook, so:
 *
 *   * exit 0 means run, exit 2 means pause (the code Claude Code's hooks
 *     treat as "block"), with "Paused by owner priority, stop and wait."
 *     and the reason on standard error; nothing goes to standard output,
 *     which a hook may pass to the model, with one exception made on
 *     purpose: run as a hook with a question from this
 *     session answered on Musterward and not yet given, check prints the
 *     hook's JSON with the answer as additionalContext (ask.ts,
 *     answersForCheck), and only after a "run"; the same goes for a
 *     person's messages to this workstream's agent, which come on
 *     the directive as `messages` and are kept in a private inbox
 *     (messages.ts), never in the cache below; and before a prompt, for the
 *     owner's briefs over this work, asked for on their own (briefs.ts);
 *   * an answer is kept per key and workstream (~/.musterward/cache,
 *     private): "run" for 60 seconds, so a hook on every tool call asks at
 *     most once a minute while working; "pause" for 15 seconds, so a paused
 *     agent resumes soon after it moves up; anything unclear for 30;
 *   * anything that is not a clear answer (no network, a refusal, a server
 *     error, an unknown workstream) lets the agent carry on, and says so on
 *     standard error: Musterward being away must never stop anyone's work.
 *     That outcome is kept for 30 seconds too.
 */

/** How long each kind of answer is kept, in milliseconds. */
export const CHECK_CACHE_MS = { run: 60_000, pause: 15_000, unclear: 30_000 };
/** One attempt only: a hook is waiting. */
export const CHECK_TIMEOUT_MS = 3_000;
export const PAUSED_TEXT = "Paused by owner priority, stop and wait.";

type Answer =
	| { kind: "run"; rank: number }
	| { kind: "pause"; rank: number; reason: string }
	| { kind: "unclear"; why: string };

type Cached = { v: 1; at: number; answer: Answer };

export type CheckDeps = {
	home: string;
	now: () => number;
	fetch: typeof globalThis.fetch;
	timeout: (ms: number) => AbortSignal;
	err: (line: string) => void;
	/** The activity log; the question asked is recorded there. */
	activity?: Activity;
};

function cachePath(
	home: string,
	keyId: string,
	slug: string,
	repository?: string | null,
): string {
	const name = createHash("sha256")
		.update(`${keyId}\n${slug}\n${repository ?? ""}`)
		.digest("hex")
		.slice(0, 32);
	return join(privateDir(home, "cache"), `directive-${name}.json`);
}

function readCached(path: string, now: number): Answer | null {
	try {
		if (!existsSync(path)) return null;
		const c = JSON.parse(readFileSync(path, "utf8")) as Cached;
		if (c?.v !== 1 || typeof c.at !== "number") return null;
		const ttl = CHECK_CACHE_MS[c.answer?.kind] ?? 0;
		if (now - c.at < 0 || now - c.at >= ttl) return null;
		return c.answer;
	} catch {
		return null;
	}
}

function writeCached(path: string, now: number, answer: Answer): void {
	try {
		writeFileAtomic(path, JSON.stringify({ v: 1, at: now, answer }));
	} catch {
		// A cache that cannot be written only means asking again.
	}
}

/** Only plain, short text from the server is ever printed. */
function plain(text: unknown, max = 200): string | null {
	if (typeof text !== "string") return null;
	const t = text.replace(/[^\x20-\x7e -ɏ]/g, "").trim();
	return t === "" ? null : t.slice(0, max);
}

/** The directive's answer, and the messages that came with it. */
function parseAnswer(
	status: number,
	body: string,
): { answer: Answer; messages: Message[] } {
	if (status !== 200)
		return {
			answer: { kind: "unclear", why: `status ${status}` },
			messages: [],
		};
	let j: Record<string, unknown>;
	try {
		j = JSON.parse(body) as Record<string, unknown>;
	} catch {
		return { answer: { kind: "unclear", why: "not JSON" }, messages: [] };
	}
	if (typeof j !== "object" || j === null)
		return { answer: { kind: "unclear", why: "not JSON" }, messages: [] };
	const answer = directiveOf(j);
	return {
		answer,
		messages: answer.kind === "unclear" ? [] : parseMessages(j.messages),
	};
}

function directiveOf(j: Record<string, unknown>): Answer {
	const rank =
		typeof j.rank === "number" && Number.isSafeInteger(j.rank) && j.rank > 0
			? j.rank
			: 0;
	if (j.directive === "run") return { kind: "run", rank };
	if (j.directive === "pause")
		return {
			kind: "pause",
			rank,
			reason: plain(j.reason) ?? "A higher-priority item is running.",
		};
	return { kind: "unclear", why: "unknown answer" };
}

async function ask(
	d: CheckDeps,
	input: {
		origin: URL;
		keyId: string;
		privateKey: KeyObject;
		slug: string;
		repository?: string | null;
	},
): Promise<{ answer: Answer; messages: Message[] }> {
	const req = signDirective({ ...input, nowMs: d.now() });
	let res: Response;
	try {
		res = await d.fetch(req.url, {
			method: "GET",
			headers: req.headers,
			redirect: "manual",
			signal: d.timeout(CHECK_TIMEOUT_MS),
		});
	} catch {
		return { answer: { kind: "unclear", why: "not reached" }, messages: [] };
	}
	let body = "";
	try {
		// Room for ten messages of 600 characters.
		body = (await res.text()).slice(0, 16_384);
	} catch {
		return { answer: { kind: "unclear", why: "no answer" }, messages: [] };
	}
	const { answer, messages } = parseAnswer(res.status, body);
	const u = new URL(req.url);
	d.activity?.record(
		"request",
		answer.kind === "pause"
			? "Asked Musterward whether to carry on: pause"
			: answer.kind === "run"
				? "Asked Musterward whether to carry on: run"
				: "Asked Musterward whether to carry on: no clear answer",
		{
			method: "GET",
			path: `${u.pathname}${u.search}`,
			status: res.status,
			key_id: input.keyId,
			signature: "signed",
		},
	);
	return { answer, messages };
}

/** Says what the answer means and returns the exit code. */
function finish(d: CheckDeps, a: Answer): number {
	if (a.kind === "pause") {
		d.err(PAUSED_TEXT);
		d.err(`${a.reason}${a.rank > 0 ? ` (now #${a.rank})` : ""}`);
		d.err("Musterward lets this workstream run again when it moves up.");
		return 2;
	}
	if (a.kind === "unclear")
		d.err(
			`mw-push check: Musterward gave no clear answer (${a.why}), so carrying on.`,
		);
	return 0;
}

/**
 * The answer for this key and workstream, from the cache while it is fresh
 * (CHECK_CACHE_MS), otherwise from Musterward. `loadKey` is called only when
 * Musterward must be asked.
 */
export async function runCheck(
	d: CheckDeps,
	input: {
		origin: URL;
		keyId: string;
		slug: string;
		repository?: string | null;
		loadKey: () => Promise<KeyObject | null>;
		/** Called when there was no clear answer, just now or as cached. */
		unclear?: () => void;
	},
): Promise<number> {
	const now = d.now();
	const path = cachePath(d.home, input.keyId, input.slug, input.repository);
	const cached = readCached(path, now);
	if (cached?.kind === "unclear") input.unclear?.();
	if (cached) return finish(d, cached);
	const privateKey = await input.loadKey();
	const { answer, messages } = privateKey
		? await ask(d, { ...input, privateKey })
		: {
				answer: { kind: "unclear", why: "no usable key" } as Answer,
				messages: [],
			};
	writeCached(path, now, answer);
	if (answer.kind === "unclear") input.unclear?.();
	if (messages.length > 0)
		saveMessages(d.home, d.now(), {
			keyId: input.keyId,
			workstream: input.slug,
			messages,
		});
	logCall(d.home, d.now(), {
		command: "check",
		outcome:
			answer.kind === "unclear"
				? "unexpected_status"
				: answer.kind === "pause"
					? "paused"
					: "accepted",
		method: "GET",
		path: "/v1/directive",
		...(answer.kind === "unclear" ? { reason: answer.why } : {}),
	});
	return finish(d, answer);
}

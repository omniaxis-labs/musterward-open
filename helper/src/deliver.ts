import type { KeyObject } from "node:crypto";
import type { Activity } from "./activity.ts";
import { type CallRecord, logCall } from "./log.ts";
import { type SignedRequest, signRequest } from "./sign.ts";

export type NetDeps = {
	home: string;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	fetch: typeof globalThis.fetch;
	/** A signal that aborts after `ms`: one attempt's time limit. */
	timeout: (ms: number) => AbortSignal;
	/** The activity log (transparency); each attempt is recorded there too. */
	activity?: Activity;
};

/**
 * How long to keep trying before leaving the event in the spool.
 *
 * - `send` runs inside a coding tool's hook, so it gives up after about
 *   10 s in all: try, wait 1 s, try, wait 5 s, try, then spool.
 * - `spool --flush` has no caller waiting: 1 s, 5 s, 30 s, then it stops.
 *
 * A Retry-After from the server lengthens a wait, never shortens it.
 */
export type Policy = {
	command: CallRecord["command"];
	waits: readonly number[];
	attemptTimeoutMs: number;
	/** Total budget from the first attempt; none for a flush. */
	budgetMs?: number;
	/** A Retry-After longer than this ends the run and keeps the event. */
	maxRetryAfterMs: number;
};

export const SEND_POLICY: Policy = {
	command: "send",
	waits: [1_000, 5_000],
	attemptTimeoutMs: 4_000,
	budgetMs: 10_000,
	maxRetryAfterMs: 10_000,
};

/**
 * A coding session's moment: one attempt of 3 seconds, never
 * a wait, so a hook is never in the agent's way; then the spool.
 */
export const SESSION_POLICY: Policy = {
	command: "session",
	waits: [],
	attemptTimeoutMs: 3_000,
	budgetMs: 4_000,
	maxRetryAfterMs: 0,
};

export const FLUSH_POLICY: Policy = {
	command: "flush",
	waits: [1_000, 5_000, 30_000],
	attemptTimeoutMs: 10_000,
	maxRetryAfterMs: 5 * 60_000,
};

/** An attempt shorter than this is not worth starting. */
const MIN_ATTEMPT_MS = 250;

type Attempt =
	| { kind: "accepted"; status: number; body?: string }
	| { kind: "unexpected"; status: number }
	| { kind: "rejected"; status: number; reason?: string }
	| { kind: "retry"; status?: number; retryAfterMs?: number };

/**
 * accepted: 202. rejected: a final refusal. unexpected: a success code other
 * than 202, which the ingest endpoint never sends, so the origin is probably
 * wrong; the event stays spooled. pending: not reached; it stays spooled.
 */
export type Delivery = "accepted" | "rejected" | "unexpected" | "pending";

function retryAfterMs(value: string | null, nowMs: number): number | undefined {
	if (!value) return undefined;
	const v = value.trim();
	if (/^\d{1,7}$/.test(v)) return Number(v) * 1000;
	const at = Date.parse(v);
	return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
}

/**
 * One POST. Redirects are never followed: any 3xx is a refusal, so the body
 * can only ever reach the configured origin. Only 202 is done; another 2xx
 * means something other than the ingest endpoint answered. 408, 429 and 5xx
 * are worth another try; every other answer is final.
 */
async function postOnce(
	d: NetDeps,
	allowed: URL,
	req: SignedRequest,
	timeoutMs: number,
): Promise<Attempt> {
	if (new URL(req.url).origin !== allowed.origin)
		throw new Error("refusing a request to another host");
	let res: Response;
	try {
		res = await d.fetch(req.url, {
			method: req.method,
			headers: req.headers,
			body: req.body,
			redirect: "manual",
			signal: d.timeout(timeoutMs),
		});
	} catch {
		return { kind: "retry" };
	}
	const s = res.status;
	// A refusal names its reason ({"error": "title_required"}); it is read so
	// the person is told what it was. Nothing else is read.
	let reason: string | undefined;
	if (s >= 400 && s < 500 && s !== 408 && s !== 429) {
		try {
			const t = (await res.text()).slice(0, 2_048);
			const e = (JSON.parse(t) as { error?: unknown }).error;
			if (typeof e === "string" && /^[a-z_]{1,40}$/.test(e)) reason = e;
		} catch {
			// No reason given.
		}
	} else if (s === 202) {
		// An ask's 202 carries the question's id; read, never trusted
		// beyond that, and at most 2 KB.
		try {
			return {
				kind: "accepted",
				status: s,
				body: (await res.text()).slice(0, 2_048),
			};
		} catch {
			return { kind: "accepted", status: s };
		}
	} else await res.body?.cancel().catch(() => undefined);
	if (s === 202) return { kind: "accepted", status: s };
	if (s >= 200 && s < 300) return { kind: "unexpected", status: s };
	if (s === 408 || s === 429 || s >= 500) {
		const ra = retryAfterMs(res.headers.get("retry-after"), d.now());
		return ra === undefined
			? { kind: "retry", status: s }
			: { kind: "retry", status: s, retryAfterMs: ra };
	}
	return reason === undefined
		? { kind: "rejected", status: s }
		: { kind: "rejected", status: s, reason };
}

/**
 * Signs and posts one event body, re-signing every attempt with a fresh
 * timestamp. Each attempt is written to the call log.
 */
export async function deliver(
	d: NetDeps,
	policy: Policy,
	input: {
		url: URL;
		keyId: string;
		privateKey: KeyObject;
		eventId: string;
		body: string;
		/** When the command began; the budget runs from there. */
		startMs?: number;
		/** The activity log's line for a 202, when not a status update. */
		summary?: string;
		/**
		 * What the activity log shows of the body; the body itself unless
		 * given (a question's entry carries its ids, not its text).
		 */
		logged?: unknown;
	},
): Promise<{
	result: Delivery;
	status?: number;
	reason?: string;
	/** The 202's body, for an ask (the question's id). */
	body?: string;
}> {
	const start = input.startMs ?? d.now();
	const deadline =
		policy.budgetMs === undefined ? undefined : start + policy.budgetMs;
	const bytes = Buffer.byteLength(input.body);
	for (let i = 0; ; i++) {
		let timeoutMs = policy.attemptTimeoutMs;
		if (deadline !== undefined) {
			const remaining = deadline - d.now();
			if (remaining < MIN_ATTEMPT_MS) return { result: "pending" };
			timeoutMs = Math.min(timeoutMs, remaining);
		}
		const req = signRequest({
			url: input.url,
			keyId: input.keyId,
			privateKey: input.privateKey,
			eventId: input.eventId,
			body: input.body,
			nowMs: d.now(),
		});
		const a = await postOnce(d, input.url, req, timeoutMs);
		let sent: unknown = input.logged ?? input.body;
		if (input.logged === undefined)
			try {
				sent = JSON.parse(input.body);
			} catch {
				// Shown as text.
			}
		d.activity?.record(
			a.kind === "accepted"
				? "request"
				: a.kind === "retry"
					? "error"
					: "request",
			a.kind === "accepted"
				? (input.summary ?? "Sent a status update to Musterward")
				: a.status === undefined
					? "Could not reach Musterward; the update is kept to send later"
					: `Musterward answered ${a.status} to a status update`,
			{
				method: "POST",
				path: input.url.pathname,
				...(a.status === undefined ? {} : { status: a.status }),
				...(a.kind === "rejected" && a.reason ? { reason: a.reason } : {}),
				bytes,
				key_id: input.keyId,
				signature: "signed",
				body: sent,
			},
		);
		logCall(d.home, d.now(), {
			command: policy.command,
			outcome:
				a.kind === "retry"
					? a.status === undefined
						? "failed"
						: "retry"
					: a.kind === "unexpected"
						? "unexpected_status"
						: a.kind,
			event_id: input.eventId,
			method: "POST",
			path: input.url.pathname,
			...(a.status === undefined ? {} : { status: a.status }),
			...(a.kind === "rejected" && a.reason ? { reason: a.reason } : {}),
			bytes,
		});
		if (a.kind === "rejected")
			return {
				result: "rejected",
				status: a.status,
				...(a.reason ? { reason: a.reason } : {}),
			};
		if (a.kind === "accepted")
			return {
				result: "accepted",
				status: a.status,
				...(a.body === undefined ? {} : { body: a.body }),
			};
		if (a.kind !== "retry") return { result: a.kind, status: a.status };
		const step = policy.waits[i];
		if (step === undefined) return { result: "pending" };
		if ((a.retryAfterMs ?? 0) > policy.maxRetryAfterMs)
			return { result: "pending" };
		const wait = Math.max(step, a.retryAfterMs ?? 0);
		if (deadline !== undefined && d.now() + wait + MIN_ATTEMPT_MS > deadline)
			return { result: "pending" };
		await d.sleep(wait);
	}
}

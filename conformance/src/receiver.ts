import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { CASES, type Case, type Request } from "./cases.ts";
import type { Outcome, Result } from "./report.ts";

/**
 * The receiver side: sends each case to a receiver and judges the status.
 * Redirects are not followed, so a signed request goes nowhere else.
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ANSWER_MS = 15_000;
/** How long to wait when told to try later, without being told when. */
const WAIT_MS = 60_000;
const MAX_WAIT_MS = 120_000;
const MAX_WAITS = 2;
/** This many in a row that cannot be judged, and the rest are not tried. */
const GIVE_UP = 5;
/** "Try later": says nothing about the case. */
const LATER = new Set([429, 503]);

/** Where events go, or why this origin is not used. */
export function eventsUrl(origin: string): URL | string {
	let u: URL;
	try {
		u = new URL(origin);
	} catch {
		return "The receiver's address must be a URL.";
	}
	if (u.username || u.password || u.search || u.hash || u.pathname !== "/")
		return "Give the receiver's origin only, such as https://receiver.example.test";
	if (
		u.protocol !== "https:" &&
		!(u.protocol === "http:" && LOOPBACK.has(u.hostname))
	)
		return "Plain HTTP is used only for a receiver on this computer.";
	u.pathname = "/v1/events";
	return u;
}

/** Delivers one request; null when there was no answer. */
export type Send = (r: Request) => Promise<Response | null>;

export const sendTo =
	(url: URL): Send =>
	async (r) => {
		try {
			const res = await fetch(url, {
				method: "POST",
				headers: r.headers,
				body: r.body,
				redirect: "manual",
				signal: AbortSignal.timeout(ANSWER_MS),
			});
			// Read here, so that a body that never ends is no answer either.
			const text = await res.text();
			return new Response(text || null, {
				status: res.status,
				headers: res.headers,
			});
		} catch {
			return null;
		}
	};

/** Retry-After in milliseconds: seconds, or a date. */
export function retryAfterMs(value: string | null, nowMs: number): number {
	if (value === null) return WAIT_MS;
	if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
	const at = Date.parse(value);
	return Number.isFinite(at) ? Math.max(0, at - nowMs) : WAIT_MS;
}

type Said = { outcome: Outcome; got: string } | { later: number; got: string };

async function once(
	send: Send,
	c: Case,
	requests: Request[],
	now: () => number,
): Promise<Said> {
	for (const [i, r] of requests.entries()) {
		const last = i === requests.length - 1;
		const res = await send(r);
		if (res === null) return { outcome: "unjudged", got: "no answer" };
		if (LATER.has(res.status))
			return {
				later: retryAfterMs(res.headers.get("retry-after"), now()),
				got: `${res.status}, try later`,
			};
		const want: readonly number[] = last ? c.want : [202];
		if (!want.includes(res.status))
			return {
				outcome: "fail",
				got: `${res.status}, not ${want.join(" or ")}${last ? "" : " for the first request"}`,
			};
		const said = `${[...res.headers].flat().join("\n")}\n${await res.text()}`;
		if (r.never && said.includes(r.never))
			return {
				outcome: "fail",
				got: `${res.status}, and the answer repeats the credential`,
			};
		if (last) return { outcome: "pass", got: String(res.status) };
	}
	return { outcome: "unjudged", got: "nothing was sent" };
}

export async function testReceiver(o: {
	send: Send;
	keyId: string;
	key: KeyObject;
	now?: () => number;
	wait?: (ms: number) => Promise<void>;
	cases?: readonly Case[];
}): Promise<Result[]> {
	const now = o.now ?? Date.now;
	const wait =
		o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const keys = {
		id: o.keyId,
		key: o.key,
		stranger: generateKeyPairSync("ed25519").privateKey,
	};
	const results: Result[] = [];
	let inARow = 0;
	// One at a time: a receiver may limit how much it takes at once.
	for (const c of o.cases ?? CASES) {
		const { id, level, from } = c;
		if (inARow === GIVE_UP) {
			const got = `not tried, after ${GIVE_UP} in a row could not be judged`;
			results.push({ id, level, from, outcome: "unjudged", got });
			continue;
		}
		let said: Said;
		for (let waits = 0; ; waits++) {
			// Made anew after a wait: some cases are about the time.
			said = await once(o.send, c, c.requests(keys, now()), now);
			if (!("later" in said)) break;
			if (waits === MAX_WAITS || said.later > MAX_WAIT_MS) break;
			await wait(said.later);
		}
		const outcome = "later" in said ? "unjudged" : said.outcome;
		inARow = outcome === "unjudged" ? inARow + 1 : 0;
		results.push({ id, level, from, outcome, got: said.got });
	}
	return results;
}

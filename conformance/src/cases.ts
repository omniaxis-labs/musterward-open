import type { KeyObject } from "node:crypto";
import { signature, uuidv7 } from "./wire.ts";

/**
 * What a receiver is asked, and which answers conform. Each case comes from
 * a sentence in protocol/README.md, named in `from`. Only the status is
 * judged, and that a secret is not repeated: words in an answer are the
 * receiver's own.
 *
 * No case may ask for more than the protocol says. When one seems to need
 * it, the protocol is changed first.
 */

export type Level = "must" | "should";

export type Request = {
	headers: Record<string, string>;
	body: string;
	/** Text the answer must not contain. */
	never?: string;
};

export type Case = {
	id: string;
	level: Level;
	from: string;
	/** Statuses that conform, for the last request. Every earlier one gets 202. */
	want: readonly number[];
	requests: (k: Keys, nowMs: number) => Request[];
};

export type Keys = { id: string; key: KeyObject; stranger: KeyObject };

type Obj = Record<string, unknown>;

const ACCEPTED = [202] as const;
const KEY_REFUSED = [401] as const;
/** "The event is wrong and will never be accepted." */
const EVENT_REFUSED = [400, 413, 415, 422] as const;
/** The same, when the header's event id is wrong too: 401 is allowed. */
const WITH_HEADER_ID = [...EVENT_REFUSED, 401];
/** Allowed, though the receiver may not hold the question it names. */
const UNDERSTOOD = [202, 404] as const;
const CAP = 16 * 1024;
const BASE64URL =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Where the kit's events go, so that they are easy to find and remove. */
export const WORKSTREAM = "conformance-kit";

/** An update's data. It has a title, which a receiver may ask for. */
export const update = (over: Obj = {}): Obj => ({
	stage: "testing",
	status: "on_track",
	title: "Conformance kit",
	...over,
});

export function event(nowMs: number, over: Obj = {}): Obj {
	return {
		event_id: uuidv7(nowMs),
		occurred_at: new Date(nowMs).toISOString(),
		workstream: WORKSTREAM,
		source: { tool: "cli", session: "" },
		repository: "example.test/acme/web",
		kind: "workstream.update",
		data: update(),
		...over,
	};
}

type Change = {
	key?: KeyObject;
	keyId?: string;
	/** The event id in the header and the signature. */
	eventId?: string;
	/** Seconds to move the timestamp by. */
	skew?: number;
	headers?: Record<string, string>;
	/** Changes the signature once it is made. */
	sig?: (s: string) => string;
	/** Makes the event again, under new ids, until its signature is like this. */
	until?: (s: string) => boolean;
	/** Spaces after the JSON, to make a body of this many bytes. */
	size?: number;
	/** Changes the body after it is signed. */
	tamper?: (body: string) => string;
	never?: string;
};

function request(
	k: Keys,
	nowMs: number,
	what: Obj | string,
	c: Change = {},
): Request {
	const ts = String(Math.floor(nowMs / 1000) + (c.skew ?? 0));
	let body: string;
	let eventId: string;
	let sig: string;
	do {
		const now =
			typeof what !== "string" && c.until
				? { ...what, event_id: uuidv7(nowMs) }
				: what;
		body = (typeof now === "string" ? now : JSON.stringify(now)).padEnd(
			c.size ?? 0,
		);
		eventId =
			c.eventId ??
			(typeof now === "string" ? uuidv7(nowMs) : String(now.event_id));
		sig = signature(c.key ?? k.key, eventId, ts, body);
	} while (c.until && !c.until(sig));
	return {
		headers: {
			"Content-Type": "application/json",
			"Musterward-Key": c.keyId ?? k.id,
			"Musterward-Timestamp": ts,
			"Musterward-Event-Id": eventId,
			"Musterward-Signature": c.sig ? c.sig(sig) : sig,
			...c.headers,
		},
		body: c.tamper ? c.tamper(body) : body,
		...(c.never ? { never: c.never } : {}),
	};
}

const one = (
	id: string,
	from: string,
	want: readonly number[],
	make: (nowMs: number, k: Keys) => [Obj | string, Change?],
	level: Level = "must",
): Case => ({
	id,
	level,
	from,
	want,
	requests: (k, nowMs) => {
		const [what, change] = make(nowMs, k);
		return [request(k, nowMs, what, change)];
	},
});

const accepts = (id: string, from: string, over: Obj) =>
	one(`accepts ${id}`, from, ACCEPTED, (t) => [event(t, over)]);
const refuses = (id: string, from: string, over: Obj | ((t: number) => Obj)) =>
	one(`refuses ${id}`, from, EVENT_REFUSED, (t) => [
		event(t, typeof over === "function" ? over(t) : over),
	]);

const option = (key: string, recommended: boolean) => ({
	key,
	label: `Option ${key}`,
	description: "",
	recommended,
});
const question = (options: Obj[], over: Obj = {}) => ({
	kind: "agent.question",
	data: {
		prompt: "Which way?",
		problem: "Two ways to do it.",
		options,
		...over,
	},
});

/** Each text field, with its shortest and longest (section 3). */
type Texts = Record<string, readonly [min: number, max: number]>;
const UPDATE_TEXT: Texts = {
	title: [2, 120],
	programme: [2, 120],
	next: [0, 300],
	owner_action: [0, 300],
	note: [0, 600],
	branch: [0, 200],
	doc: [0, 300],
};
const QUESTION_TEXT: Texts = {
	prompt: [2, 300],
	problem: [1, 600],
	impact: [0, 600],
	positive: [0, 400],
	negative: [0, 400],
};
const OPTION_TEXT: Texts = { label: [1, 80], description: [0, 200] };
const CONTEXT_TEXT: Texts = { context: [1, 1500] };
const SESSION_TEXT: Texts = { title: [2, 120], branch: [0, 200] };

const words = (n: number) =>
	"kit "
		.repeat(n)
		.slice(0, n - 1)
		.concat("k")
		.slice(0, n);
const longest = (texts: Texts): Obj =>
	Object.fromEntries(
		Object.entries(texts).map(([k, [, max]]) => [k, words(max)]),
	);
const shortest = (texts: Texts): Obj =>
	Object.fromEntries(
		Object.entries(texts).map(([k, [min]]) => [k, "k".repeat(min)]),
	);
const without = (o: Obj, field: string): Obj =>
	Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

/**
 * The shape of one object: each field it must have taken out, one it must
 * not have put in, and each of `wrong` in place of a good value.
 */
const shape = (
	what: string,
	good: Obj,
	required: readonly string[],
	wrong: ReadonlyArray<readonly [field: string, value: unknown]>,
	over: (o: Obj) => Obj,
) => [
	...required.map((f) =>
		refuses(`${what} with no ${f}`, "2", over(without(good, f))),
	),
	refuses(`${what} with an unknown field`, "2", over({ ...good, extra: 1 })),
	...wrong.map(([f, v]) =>
		refuses(
			`${what} whose ${f} is ${JSON.stringify(v)}`,
			"2",
			over({ ...good, [f]: v }),
		),
	),
];
/** Every text field of an object, given as a number. */
const numbers = (texts: Texts) =>
	Object.keys(texts).map((k) => [k, 5] as const);
const of = (kind: string) => (data: Obj) => ({ kind, data });

/** One case for each text just over its longest, or just under its shortest. */
const outOfRange = (what: string, texts: Texts, over: (o: Obj) => Obj) =>
	Object.entries(texts).flatMap(([k, [min, max]]) => [
		refuses(
			`${what} whose ${k} is over ${max}`,
			"3",
			over({ [k]: words(max + 1) }),
		),
		...(min > 0
			? [
					refuses(
						`${what} whose ${k} is under ${min}`,
						"3",
						over({ [k]: "k".repeat(min - 1) }),
					),
				]
			: []),
	]);

const ID = "01900000-0000-7000-8000-000000000001";

/** Shaped like a key for a cloud account, made up and put together here. */
const MADE_UP_SECRET = ["AKIA", "CONFORMANCEKIT00"].join("");

const TOOLS = [
	"claude-code",
	"codex",
	"grok-build",
	"antigravity",
	"cli",
	"gate",
];
const STAGES = ["planning", "design", "development", "testing", "delivered"];
const STATUSES = [
	"on_track",
	"waiting_owner",
	"blocked",
	"done",
	"not_started",
	"paused",
];

export const CASES: readonly Case[] = [
	// Section 1: transport.
	one("accepts a signed event", "1", ACCEPTED, (t) => [event(t)]),
	{
		id: "accepts the same event again",
		level: "must",
		from: "1, Answers (202)",
		want: ACCEPTED,
		requests: (k, t) => {
			const r = request(k, t, event(t));
			return [r, r];
		},
	},
	{
		id: "refuses a stored event id with a different body",
		level: "must",
		from: "1, Answers (409)",
		want: [409, 422],
		requests: (k, t) => {
			const e = event(t);
			const data = update({ status: "blocked" });
			return [request(k, t, e), request(k, t, { ...e, data })];
		},
	},
	one("accepts a clock 240 seconds slow", "1", ACCEPTED, (t) => [
		event(t),
		{ skew: -240 },
	]),
	one("accepts a clock 240 seconds fast", "1", ACCEPTED, (t) => [
		event(t),
		{ skew: 240 },
	]),
	one("refuses a timestamp 360 seconds old", "1", KEY_REFUSED, (t) => [
		event(t),
		{ skew: -360 },
	]),
	one("refuses a timestamp 360 seconds ahead", "1", KEY_REFUSED, (t) => [
		event(t),
		{ skew: 360 },
	]),
	one("refuses a key it does not know", "1", KEY_REFUSED, (t) => [
		event(t),
		{ keyId: "conformance-no-such-key" },
	]),
	one("refuses another computer's signature", "1", KEY_REFUSED, (t, k) => [
		event(t),
		{ key: k.stranger },
	]),
	one("refuses a body changed after signing", "1", KEY_REFUSED, (t) => [
		event(t),
		{ tamper: (b) => b.replace("on_track", "blocked") },
	]),
	one("refuses a timestamp changed after signing", "1", KEY_REFUSED, (t) => [
		event(t),
		{
			headers: {
				"Musterward-Timestamp": String(Math.floor(t / 1000) - 5),
			},
		},
	]),
	one("refuses a signature with padding", "1", KEY_REFUSED, (t) => [
		event(t),
		{ sig: (s) => `${s}==` },
	]),
	one(
		"refuses a signature in the other base64 alphabet",
		"1",
		KEY_REFUSED,
		(t) => [
			event(t),
			{
				until: (s) => /[-_]/.test(s.slice(4)),
				sig: (s) =>
					`v1a=${s.slice(4).replaceAll("-", "+").replaceAll("_", "/")}`,
			},
		],
	),
	one(
		"refuses a signature whose unused bits are not zero",
		"1",
		KEY_REFUSED,
		(t) => [
			event(t),
			{
				// 64 bytes leave four unused bits in the last character.
				sig: (s) =>
					s.slice(0, -1) + BASE64URL[BASE64URL.indexOf(s.slice(-1)) + 1],
			},
		],
	),
	one("refuses a request with no signature", "1", KEY_REFUSED, (t) => [
		event(t),
		{ sig: () => "" },
	]),
	one("refuses a signature without its version", "1", KEY_REFUSED, (t) => [
		event(t),
		{ sig: (s) => s.slice(4) },
	]),
	one(
		"refuses a header event id that is not the body's",
		"1",
		WITH_HEADER_ID,
		(t) => [event(t), { eventId: uuidv7(t) }],
	),
	one("accepts a body of exactly 16 KB", "1", ACCEPTED, (t) => [
		event(t),
		{ size: CAP },
	]),
	one("refuses a body one byte over 16 KB", "1", EVENT_REFUSED, (t) => [
		event(t),
		{ size: CAP + 1 },
	]),
	one("refuses a body that is not JSON", "1", EVENT_REFUSED, () => [
		"{not json",
	]),
	one("refuses another content type", "1", EVENT_REFUSED, (t) => [
		event(t),
		{ headers: { "Content-Type": "text/plain" } },
	]),

	// Section 2: the envelope.
	...TOOLS.map((tool) =>
		accepts(`the tool ${tool}`, "2", { source: { tool, session: "s-1" } }),
	),
	refuses("a tool it does not know", "2", {
		source: { tool: "no-such-tool", session: "" },
	}),
	one("accepts an event with no repository", "2", ACCEPTED, (t) => {
		const { repository: _, ...rest } = event(t);
		return [rest];
	}),
	refuses("an unknown field in the event", "2", { extra: 1 }),
	...shape(
		"a source",
		{ tool: "cli", session: "" },
		["tool", "session"],
		[
			["tool", 5],
			["session", 5],
		],
		(source) => ({ source }),
	),
	...(
		[
			["workstream", 5],
			["source", "cli"],
			["repository", 5],
			["kind", 5],
			["data", []],
			["occurred_at", 1767225600],
		] as const
	).map(([field, value]) =>
		refuses(`an event whose ${field} is ${JSON.stringify(value)}`, "2", {
			[field]: value,
		}),
	),
	one("refuses an event that is a list", "2", EVENT_REFUSED, () => ["[]"]),
	...["event_id", "occurred_at", "workstream", "source", "kind", "data"].map(
		(field) =>
			one(`refuses an event with no ${field}`, "2", EVENT_REFUSED, (t) => {
				const e = event(t);
				const eventId = String(e.event_id);
				delete e[field];
				return [e, { eventId }];
			}),
	),
	one("refuses an event id that is not a UUIDv7", "1", WITH_HEADER_ID, (t) => {
		const id = uuidv7(t);
		return [event(t, { event_id: `${id.slice(0, 14)}4${id.slice(15)}` })];
	}),
	one("refuses an event id in capitals", "1", WITH_HEADER_ID, (t) => [
		// A letter is put in, so that capitals always differ.
		event(t, { event_id: `${uuidv7(t).slice(0, -1)}a`.toUpperCase() }),
	]),
	refuses("a time with an offset instead of Z", "2", (t) => ({
		occurred_at: new Date(t).toISOString().replace("Z", "+00:00"),
	})),
	refuses("a time before 2000", "2", { occurred_at: "1999-12-31T23:59:59Z" }),
	refuses("a time over five minutes ahead", "2", (t) => ({
		occurred_at: new Date(t + 6 * 60_000).toISOString(),
	})),
	refuses("a time without seconds", "2", {
		occurred_at: "2026-01-01T00:00Z",
	}),
	refuses("a day that does not exist", "2", {
		occurred_at: "2026-02-31T00:00:00Z",
	}),
	refuses("the hour 24", "2", { occurred_at: "2026-01-01T24:00:00Z" }),
	accepts("a time with no fraction of a second", "2", {
		occurred_at: "2026-01-01T00:00:00Z",
	}),
	accepts("a time with a long fraction of a second", "2", {
		occurred_at: "2026-01-01T00:00:00.1234567891Z",
	}),
	accepts("a time long ago", "2", { occurred_at: "2000-01-02T00:00:00Z" }),
	accepts("a workstream of 63 characters", "2", {
		workstream: `${WORKSTREAM}-${"a".repeat(62 - WORKSTREAM.length)}`,
	}),
	refuses("a workstream of 64 characters", "2", { workstream: "a".repeat(64) }),
	refuses("a workstream with capitals", "2", { workstream: "Conformance-Kit" }),
	refuses("a workstream that starts with a hyphen", "2", {
		workstream: "-conformance-kit",
	}),
	refuses("a repository with a scheme", "2", {
		repository: "https://example.test/acme/web",
	}),
	refuses("a repository with capitals", "2", {
		repository: "example.test/Acme/Web",
	}),
	refuses("a repository with a user", "2", {
		repository: "someone@example.test/acme/web",
	}),
	refuses("a repository with a port", "2", {
		repository: "example.test:8443/acme/web",
	}),
	refuses("a repository that is only a host", "2", {
		repository: "example.test",
	}),
	refuses("a repository over 300 characters", "2", {
		repository: `example.test${`/${"a".repeat(80)}`.repeat(4)}`,
	}),
	accepts("a repository with eight path parts", "2", {
		repository: `example.test${"/a".repeat(8)}`,
	}),
	refuses("a repository with nine path parts", "2", {
		repository: `example.test${"/a".repeat(9)}`,
	}),
	refuses("a repository with a path part over 100 characters", "2", {
		repository: `example.test/${"a".repeat(101)}`,
	}),
	refuses("a repository whose host starts with a point", "2", {
		repository: ".example.test/acme/web",
	}),
	refuses("a repository whose host is over 253 characters", "2", {
		repository: `${"a".repeat(254)}/acme/web`,
	}),
	refuses("a session over 120 characters", "2", {
		source: { tool: "cli", session: "s".repeat(121) },
	}),
	accepts("a session of 120 characters once cleaned", "2", {
		source: { tool: "cli", session: `${"s".repeat(120)}\u200b` },
	}),

	refuses("a session of 121 characters once normalised", "2", {
		// One character that NFKC makes into two.
		source: { tool: "cli", session: `${"s".repeat(119)}\ufb01` },
	}),

	// Section 3: the kinds.
	...STAGES.map((stage) =>
		accepts(`the stage ${stage}`, "3", { data: update({ stage }) }),
	),
	...STATUSES.map((status) =>
		accepts(`the status ${status}`, "3", { data: update({ status }) }),
	),
	accepts("an update with every field at its longest", "3", {
		data: update({
			...longest(UPDATE_TEXT),
			pr: 1,
			migrations: Array.from(
				{ length: 50 },
				(_, i) => `202601020304${String(i).padStart(2, "0")}`,
			),
		}),
	}),
	accepts("an update with every field at its least", "3", {
		data: update({ ...shortest(UPDATE_TEXT), pr: 1, migrations: [] }),
	}),
	accepts("120 emoji as 120 characters", "2", {
		data: update({ title: "\u{1F600}".repeat(120) }),
	}),
	refuses("121 emoji as over 120 characters", "2", {
		data: update({ title: "\u{1F600}".repeat(121) }),
	}),
	refuses("one emoji as under 2 characters", "2", {
		data: update({ title: "\u{1F600}" }),
	}),
	...shape(
		"an update",
		update(),
		["stage", "status"],
		[...numbers(UPDATE_TEXT), ["stage", 5], ["migrations", "20260102030405"]],
		(data) => ({ data }),
	),
	...outOfRange("an update", UPDATE_TEXT, (over) => ({ data: update(over) })),
	...[0, 1.5, "15"].map((pr) =>
		refuses(`the pull request ${JSON.stringify(pr)}`, "3", {
			data: update({ pr }),
		}),
	),
	refuses("a migration that is not 14 digits", "3", {
		data: update({ migrations: ["2026010203040"] }),
	}),
	refuses("51 migrations", "3", {
		data: update({ migrations: Array(51).fill("20260102030405") }),
	}),
	refuses("a stage it does not know", "3", {
		data: update({ stage: "dreaming" }),
	}),
	accepts("a heartbeat", "3", { kind: "session.heartbeat", data: {} }),
	refuses("a heartbeat that says something", "3", {
		kind: "session.heartbeat",
		data: { note: "hello" },
	}),
	...["start", "turn", "end"].map((moment) =>
		accepts(`a session's ${moment}`, "3", {
			kind: "session.status",
			data: { moment, title: "Search page", branch: "feat/search-page" },
		}),
	),
	...outOfRange("a session's status", SESSION_TEXT, (over) =>
		of("session.status")({ moment: "turn", title: "Search page", ...over }),
	),
	...shape(
		"a session's status",
		{ moment: "turn", title: "Search page" },
		["moment"],
		numbers(SESSION_TEXT),
		of("session.status"),
	),
	refuses("a session moment it does not know", "3", {
		kind: "session.status",
		data: { moment: "middle" },
	}),
	accepts(
		"a question",
		"3",
		question([option("a", true), option("b", false)], { safe_option: "b" }),
	),
	accepts(
		"a question with four options and every field at its longest",
		"3",
		question(
			["a", "b", "c", "d"].map((k) => ({
				...option(k, k === "c"),
				...longest(OPTION_TEXT),
			})),
			{
				...longest(QUESTION_TEXT),
				safe_option: null,
				urgency: "blocking",
				wait_minutes: 4320,
			},
		),
	),
	...outOfRange("a question", QUESTION_TEXT, (over) =>
		question([option("a", true), option("b", false)], over),
	),
	...outOfRange("an option", OPTION_TEXT, (over) =>
		question([{ ...option("a", true), ...over }, option("b", false)]),
	),
	refuses("a question with one option", "3", question([option("a", true)])),
	refuses(
		"a question with five options",
		"3",
		question(["a", "b", "c", "d", "e"].map((k) => option(k, k === "a"))),
	),
	refuses(
		"a question that recommends nothing",
		"3",
		question([option("a", false), option("b", false)]),
	),
	...(
		[
			["safe_option", "c"],
			["urgency", "high"],
			["wait_minutes", 4],
			["wait_minutes", 4321],
		] as const
	).map(([field, value]) =>
		refuses(
			`a question whose ${field} is ${JSON.stringify(value)}`,
			"3",
			question([option("a", true), option("b", false)], { [field]: value }),
		),
	),
	refuses(
		"a question with two recommendations",
		"3",
		question([option("a", true), option("b", true)]),
	),
	refuses(
		"a question with its options out of order",
		"3",
		question([option("b", true), option("a", false)]),
	),
	accepts("a question with three options and everything at its least", "3", {
		...question(
			["a", "b", "c"].map((k) => ({
				...option(k, k === "b"),
				...shortest(OPTION_TEXT),
			})),
			{ ...shortest(QUESTION_TEXT), urgency: "normal", wait_minutes: 5 },
		),
	}),
	...shape(
		"a question",
		question([option("a", true), option("b", false)]).data,
		["prompt", "problem", "options"],
		[
			...numbers(QUESTION_TEXT),
			["options", "a"],
			["safe_option", 5],
			["wait_minutes", "5"],
		],
		of("agent.question"),
	),
	...shape(
		"an option",
		option("a", true),
		["key", "label", "description", "recommended"],
		[...numbers(OPTION_TEXT), ["recommended", "yes"]],
		(o) => question([o, option("b", false)]),
	),
	refuses("a kind it does not know", "3", {
		kind: "conformance.no-such-kind",
		data: {},
	}),
	...["answered_at_computer", "no_longer_needed"].map((reason) =>
		one(`understands a withdrawal: ${reason}`, "3", UNDERSTOOD, (t) => [
			event(t, {
				kind: "agent.question_withdrawn",
				data: { question_id: ID, reason },
			}),
		]),
	),
	refuses("a withdrawal of something that is not an id", "3", {
		kind: "agent.question_withdrawn",
		data: { question_id: "that one", reason: "no_longer_needed" },
	}),
	one("understands the context for a request", "3", UNDERSTOOD, (t) => [
		event(t, {
			kind: "agent.question_context",
			data: { request_id: ID, ...longest(CONTEXT_TEXT) },
		}),
	]),
	...shape(
		"a withdrawal",
		{ question_id: ID, reason: "no_longer_needed" },
		["question_id", "reason"],
		[],
		of("agent.question_withdrawn"),
	),
	...shape(
		"a context",
		{ request_id: ID, context: "More." },
		["request_id", "context"],
		[
			["request_id", "that one"],
			["context", 5],
		],
		of("agent.question_context"),
	),
	...outOfRange("a context", CONTEXT_TEXT, (over) => ({
		kind: "agent.question_context",
		data: { request_id: ID, ...over },
	})),
	refuses("a withdrawal for no reason it knows", "3", {
		kind: "agent.question_withdrawn",
		data: { question_id: ID, reason: "bored" },
	}),

	// Section 4: secrets.
	one(
		"refuses an event with a credential in it",
		"4",
		EVENT_REFUSED,
		(t) => [
			event(t, {
				data: update({ note: `Uses ${MADE_UP_SECRET}` }),
			}),
		],
		"should",
	),
	{
		id: "does not repeat a credential in its answer",
		level: "must",
		from: "4",
		want: [...ACCEPTED, ...EVENT_REFUSED],
		requests: (k, t) => [
			request(
				k,
				t,
				event(t, {
					data: update({ note: `Uses ${MADE_UP_SECRET}` }),
				}),
				{ never: MADE_UP_SECRET },
			),
		],
	},
];

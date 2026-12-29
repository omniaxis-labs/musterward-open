/**
 * The closed event schema of protocol v1, for the kinds a developer's
 * computer sends. Every object is strict: an unknown field is refused, so a
 * sender cannot smuggle data past the receiver. Text is cleaned (invisible
 * and control characters removed, NFKC) before its length is counted.
 */

export const STAGES = [
	"planning",
	"design",
	"development",
	"testing",
	"delivered",
] as const;
export const STATUSES = [
	"on_track",
	"waiting_owner",
	"blocked",
	"done",
	"not_started",
	"paused",
] as const;
export const TOOLS = [
	"claude-code",
	"codex",
	"grok-build",
	"antigravity",
	"cli",
	"gate",
] as const;
export const KINDS = [
	"workstream.update",
	"session.heartbeat",
	"session.status",
	"agent.question",
	"agent.question_withdrawn",
	"agent.question_context",
] as const;

export type Kind = (typeof KINDS)[number];

export type Event = {
	event_id: string;
	occurred_at: string;
	workstream: string;
	kind: Kind;
	source: { tool: string; session: string };
	repository?: string;
	data: Record<string, unknown>;
};

export type Parsed = { ok: true; event: Event } | { ok: false; path: string };

const UUID_V7 =
	/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID =
	/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|0{8}-0{4}-0{4}-0{4}-0{12})$/i;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REPOSITORY = /^[a-z0-9][a-z0-9.-]{0,252}(\/[a-z0-9._~-]{1,100}){1,8}$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const INVISIBLE =
	/(?!\n)\p{Cc}|\p{Cf}|\p{Default_Ignorable_Code_Point}|[ᅟᅠ឴឵᠎⠀ㅤ]/gu;
const EARLIEST_MS = Date.UTC(2000, 0, 1);
const AHEAD_MS = 5 * 60_000;

export function cleanText(s: string): string {
	return s
		.replace(INVISIBLE, "")
		.normalize("NFKC")
		.replace(INVISIBLE, "")
		.trim();
}

class Refusal extends Error {
	readonly path: string;
	constructor(path: string) {
		super(path);
		this.path = path;
	}
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function only(o: unknown, keys: readonly string[], path: string): Obj {
	if (!isObj(o)) throw new Refusal(path);
	for (const k of Object.keys(o))
		if (!keys.includes(k)) throw new Refusal(`${path}.${k}`);
	return o;
}

function text(
	o: Obj,
	key: string,
	min: number,
	max: number,
	path: string,
	optional = false,
): void {
	const v = o[key];
	if (v === undefined && optional) return;
	if (typeof v !== "string") throw new Refusal(`${path}.${key}`);
	const t = cleanText(v);
	// Characters are code points: an emoji is one, not two.
	const length = [...t].length;
	if (length < min || length > max) throw new Refusal(`${path}.${key}`);
	o[key] = t;
}

function oneOf(
	o: Obj,
	key: string,
	values: readonly string[],
	path: string,
	optional = false,
): void {
	const v = o[key];
	if (v === undefined && optional) return;
	if (typeof v !== "string" || !values.includes(v))
		throw new Refusal(`${path}.${key}`);
}

function intIn(
	o: Obj,
	key: string,
	min: number,
	max: number,
	path: string,
): void {
	const v = o[key];
	if (v === undefined) return;
	if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
		throw new Refusal(`${path}.${key}`);
}

function checkData(kind: Kind, raw: unknown): Obj {
	const p = "data";
	switch (kind) {
		case "workstream.update": {
			const d = only(
				raw,
				[
					"stage",
					"status",
					"title",
					"programme",
					"next",
					"owner_action",
					"note",
					"branch",
					"pr",
					"migrations",
					"doc",
				],
				p,
			);
			oneOf(d, "stage", STAGES, p);
			oneOf(d, "status", STATUSES, p);
			text(d, "title", 2, 120, p, true);
			text(d, "programme", 2, 120, p, true);
			text(d, "next", 0, 300, p, true);
			text(d, "owner_action", 0, 300, p, true);
			text(d, "note", 0, 600, p, true);
			text(d, "branch", 0, 200, p, true);
			text(d, "doc", 0, 300, p, true);
			intIn(d, "pr", 1, Number.MAX_SAFE_INTEGER, p);
			if (d.migrations !== undefined) {
				const m = d.migrations;
				if (
					!Array.isArray(m) ||
					m.length > 50 ||
					!m.every((x) => typeof x === "string" && /^\d{14}$/.test(x))
				)
					throw new Refusal(`${p}.migrations`);
			}
			return d;
		}
		case "session.heartbeat":
			return only(raw, [], p);
		case "session.status": {
			const d = only(raw, ["moment", "title", "branch"], p);
			oneOf(d, "moment", ["start", "turn", "end"], p);
			text(d, "title", 2, 120, p, true);
			text(d, "branch", 0, 200, p, true);
			return d;
		}
		case "agent.question": {
			const d = only(
				raw,
				[
					"prompt",
					"problem",
					"impact",
					"positive",
					"negative",
					"options",
					"safe_option",
					"urgency",
					"wait_minutes",
				],
				p,
			);
			text(d, "prompt", 2, 300, p);
			text(d, "problem", 1, 600, p);
			text(d, "impact", 0, 600, p, true);
			text(d, "positive", 0, 400, p, true);
			text(d, "negative", 0, 400, p, true);
			oneOf(d, "urgency", ["normal", "blocking"], p, true);
			intIn(d, "wait_minutes", 5, 4320, p);
			const opts = d.options;
			if (!Array.isArray(opts) || opts.length < 2 || opts.length > 4)
				throw new Refusal(`${p}.options`);
			const keys = ["a", "b", "c", "d"];
			let recommended = 0;
			opts.forEach((o, i) => {
				const op = `${p}.options.${i}`;
				const opt = only(o, ["key", "label", "description", "recommended"], op);
				if (opt.key !== keys[i]) throw new Refusal(`${op}.key`);
				text(opt, "label", 1, 80, op);
				text(opt, "description", 0, 200, op);
				if (typeof opt.recommended !== "boolean")
					throw new Refusal(`${op}.recommended`);
				if (opt.recommended) recommended++;
			});
			if (recommended !== 1) throw new Refusal(`${p}.options`);
			if (d.safe_option !== undefined && d.safe_option !== null) {
				if (!keys.slice(0, opts.length).includes(d.safe_option as string))
					throw new Refusal(`${p}.safe_option`);
			}
			return d;
		}
		case "agent.question_withdrawn": {
			const d = only(raw, ["question_id", "reason"], p);
			if (typeof d.question_id !== "string" || !UUID.test(d.question_id))
				throw new Refusal(`${p}.question_id`);
			oneOf(d, "reason", ["answered_at_computer", "no_longer_needed"], p);
			return d;
		}
		case "agent.question_context": {
			const d = only(raw, ["request_id", "context"], p);
			if (typeof d.request_id !== "string" || !UUID.test(d.request_id))
				throw new Refusal(`${p}.request_id`);
			text(d, "context", 1, 1500, p);
			return d;
		}
	}
	throw new Refusal("kind");
}

/** Checks one decoded body against protocol v1. */
export function parseEvent(json: unknown, nowMs: number): Parsed {
	try {
		const e = only(
			json,
			[
				"event_id",
				"occurred_at",
				"workstream",
				"source",
				"repository",
				"kind",
				"data",
			],
			"event",
		);
		if (typeof e.event_id !== "string" || !UUID_V7.test(e.event_id))
			throw new Refusal("event.event_id");
		const at = e.occurred_at;
		const atMs = typeof at === "string" ? Date.parse(at) : Number.NaN;
		if (
			typeof at !== "string" ||
			!UTC_TIME.test(at) ||
			!Number.isFinite(atMs) ||
			// 31 February and 24:00 parse, but as another day.
			new Date(atMs).toISOString().slice(0, 19) !== at.slice(0, 19) ||
			atMs < EARLIEST_MS ||
			atMs > nowMs + AHEAD_MS
		)
			throw new Refusal("event.occurred_at");
		if (typeof e.workstream !== "string" || !SLUG.test(e.workstream))
			throw new Refusal("event.workstream");
		const src = only(e.source, ["tool", "session"], "event.source");
		oneOf(src, "tool", TOOLS, "event.source");
		text(src, "session", 0, 120, "event.source");
		if (e.repository !== undefined) {
			if (
				typeof e.repository !== "string" ||
				e.repository.length > 300 ||
				!REPOSITORY.test(e.repository)
			)
				throw new Refusal("event.repository");
		}
		if (typeof e.kind !== "string" || !KINDS.includes(e.kind as Kind))
			throw new Refusal("event.kind");
		const kind = e.kind as Kind;
		const data = checkData(kind, e.data);
		const event: Event = {
			event_id: e.event_id,
			occurred_at: at,
			workstream: e.workstream,
			kind,
			source: src as Event["source"],
			data,
		};
		if (typeof e.repository === "string") event.repository = e.repository;
		return { ok: true, event };
	} catch (err) {
		if (err instanceof Refusal) return { ok: false, path: err.path };
		throw err;
	}
}

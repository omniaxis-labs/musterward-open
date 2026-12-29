import { REPOSITORY, REPOSITORY_MAX } from "./intake/repository.ts";
import { findSecret, findSecretInEvent } from "./intake/secret-filter.ts";
import { cleanText } from "./intake/text.ts";

/**
 * The events this client sends, checked against the same rules as the
 * service's closed schema before anything
 * leaves the machine. The client sends a subset of that schema: a heartbeat,
 * or a status update with a stage, a status, a title and a short note (send),
 * plus the programme, next step, owner action, branch, pull request and
 * migrations a board import carries, and the owner's questions:
 * `agent.question` and `agent.question_withdrawn`, and the agent's reply to
 * the owner's request for more context: `agent.question_context`; and a
 * train, a set of changes merged together: `train.registered`.
 *
 * Plain code rather than the schema itself, because the server's schema is
 * written with a third-party library and this client has no dependencies.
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

/** Who can ask the owner a question. */
export const ASKING_TOOLS = ["claude-code", "codex", "cli"] as const;
/**
 * Who can send: these, the coding tools that only report, or `gate` for a
 * script that checks and lands changes.
 */
export const TOOLS = [
	...ASKING_TOOLS,
	"grok-build",
	"antigravity",
	"gate",
] as const;

export type Stage = (typeof STAGES)[number];
export type Status = (typeof STATUSES)[number];
export type Tool = (typeof TOOLS)[number];

type Envelope = {
	event_id: string;
	occurred_at: string;
	workstream: string;
	source: { tool: Tool; session: string };
	/** Where the agent works, normalised; absent when unknown. */
	repository?: string;
};

/** The server's event type. Fields this client never sends are optional. */
export type MwEvent =
	| (Envelope & {
			kind: "workstream.update";
			data: {
				stage: Stage;
				status: Status;
				title?: string;
				programme?: string;
				next?: string;
				owner_action?: string;
				note?: string;
				branch?: string;
				pr?: number;
				migrations?: string[];
				doc?: string;
			};
	  })
	| (Envelope & { kind: "session.heartbeat"; data: Record<string, never> })
	| (Envelope & {
			kind: "session.status";
			data: {
				/** A session started, finished a turn, or ended. */
				moment: "start" | "turn" | "end";
				/** The workstream's title, used only when it is new. */
				title?: string;
				/** The branch the session works on, as git names it. */
				branch?: string;
			};
	  })
	| (Envelope & { kind: "agent.question"; data: QuestionData })
	| (Envelope & {
			kind: "agent.question_withdrawn";
			data: { question_id: string; reason: WithdrawReason };
	  })
	| (Envelope & {
			kind: "agent.question_context";
			data: { request_id: string; context: string };
	  })
	| (Envelope & {
			kind: "train.registered";
			/** Required for a train: the repository it was cut in. */
			repository: string;
			data: TrainData;
	  });

/** A train: a set of changes merged together through one pull request. */
export type TrainData = {
	/** The train's own name, as it was cut. */
	train: string;
	pr?: number;
	/** The full head commit the train was cut at. */
	head_sha: string;
};

/** A train's name: letters, digits, dots, slashes, hyphens, underscores. */
export const TRAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
export const FULL_SHA = /^[0-9a-f]{40}$/;

/** Option keys, in order: an agent gives two to four options. */
export const OPTION_KEYS = ["a", "b", "c", "d"] as const;
export type OptionKey = (typeof OPTION_KEYS)[number];
export const WITHDRAW_REASONS = [
	"answered_at_computer",
	"no_longer_needed",
] as const;
export type WithdrawReason = (typeof WITHDRAW_REASONS)[number];

export type QuestionOption = {
	key: OptionKey;
	label: string;
	description: string;
	recommended: boolean;
};

/**
 * A question for the owner: the problem and its impact,
 * the good and the bad of acting, and two to four options with exactly one
 * recommended. Musterward adds "Other" for the owner's own words.
 */
export type QuestionData = {
	prompt: string;
	problem: string;
	impact?: string;
	positive?: string;
	negative?: string;
	options: QuestionOption[];
	safe_option?: OptionKey | null;
	urgency?: "normal" | "blocking";
	wait_minutes?: number;
};

export type CheckResult =
	| { ok: true; event: MwEvent }
	| { ok: false; problems: string[] };

/** The largest body the server reads. */
export const MAX_BODY_BYTES = 16 * 1024;

export const UUID_V7 =
	/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A migration id as the server takes it: a 14-digit timestamp. */
export const MIGRATION_ID = /^\d{14}$/;
/** The update fields this client may send (send uses the first four). */
const UPDATE_FIELDS = [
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
] as const;
/** A question id as Musterward gives it. */
export const QUESTION_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const QUESTION_FIELDS = [
	"prompt",
	"problem",
	"impact",
	"positive",
	"negative",
	"options",
	"safe_option",
	"urgency",
	"wait_minutes",
] as const;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const OCCURRED_AT_MIN_MS = Date.UTC(2000, 0, 1);
const OCCURRED_AT_MAX_AHEAD_MS = 5 * 60_000;

type Obj = Record<string, unknown>;

function isObject(v: unknown): v is Obj {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function onlyKeys(o: Obj, allowed: readonly string[]): boolean {
	return Object.keys(o).every((k) => allowed.includes(k));
}

function oneOf<T extends string>(list: readonly T[], v: unknown): v is T {
	return typeof v === "string" && (list as readonly string[]).includes(v);
}

/** The first `max` characters, never half of one. */
export const cutText = (s: string, max: number): string =>
	[...s].slice(0, max).join("");

/** Cleaned and trimmed free text within the length limits, or null. */
function text(v: unknown, min: number, max: number): string | null {
	if (typeof v !== "string") return null;
	const s = cleanText(v).trim();
	// Characters are code points, as the protocol and the service count them.
	const length = [...s].length;
	return length >= min && length <= max ? s : null;
}

function validTime(v: unknown, nowMs: number): v is string {
	if (typeof v !== "string" || !ISO_UTC.test(v)) return false;
	const t = Date.parse(v);
	// A date such as 31 February parses but does not round-trip.
	if (
		!Number.isFinite(t) ||
		new Date(t).toISOString().slice(0, 19) !== v.slice(0, 19)
	)
		return false;
	return t >= OCCURRED_AT_MIN_MS && t <= nowMs + OCCURRED_AT_MAX_AHEAD_MS;
}

/**
 * Checks an event and returns it cleaned, in a fixed field order, so the
 * body is the same bytes every time it is serialised. Problems name the
 * field and never repeat its value.
 */
export function checkEvent(input: unknown, nowMs: number): CheckResult {
	if (!isObject(input))
		return { ok: false, problems: ["event: must be an object"] };
	const problems: string[] = [];
	if (
		!onlyKeys(input, [
			"event_id",
			"occurred_at",
			"kind",
			"workstream",
			"source",
			"repository",
			"data",
		])
	)
		problems.push("event: has a field this client does not send");
	const { event_id, occurred_at, kind, workstream, source, repository, data } =
		input;
	if (
		repository !== undefined &&
		(typeof repository !== "string" ||
			repository.length > REPOSITORY_MAX ||
			!REPOSITORY.test(repository))
	)
		problems.push("repository: must be a normalised repository");
	if (typeof event_id !== "string" || !UUID_V7.test(event_id))
		problems.push("event_id: must be a lowercase UUIDv7");
	if (!validTime(occurred_at, nowMs))
		problems.push(
			"occurred_at: must be a UTC time from 2000 to five minutes from now",
		);
	if (typeof workstream !== "string" || !SLUG.test(workstream))
		problems.push(
			"workstream: must be lowercase letters, digits and hyphens, starting with a letter or digit, at most 63 characters",
		);

	let tool: Tool | null = null;
	let session: string | null = null;
	if (!isObject(source) || !onlyKeys(source, ["tool", "session"])) {
		problems.push("source: must hold only a tool and a session");
	} else {
		if (oneOf(TOOLS, source.tool)) tool = source.tool;
		else problems.push(`source.tool: must be one of ${TOOLS.join(", ")}`);
		session = text(source.session, 0, 120);
		if (session === null)
			problems.push("session: must be text of at most 120 characters");
	}

	let out: MwEvent["data"] | null = null;
	if (kind === "session.heartbeat") {
		if (!isObject(data) || Object.keys(data).length > 0)
			problems.push("data: a heartbeat carries no data");
		else out = {};
	} else if (kind === "workstream.update") {
		if (!isObject(data) || !onlyKeys(data, UPDATE_FIELDS)) {
			problems.push(`data: must hold only ${UPDATE_FIELDS.join(", ")}`);
		} else {
			const d: Extract<MwEvent, { kind: "workstream.update" }>["data"] = {
				stage: "planning",
				status: "on_track",
			};
			if (oneOf(STAGES, data.stage)) d.stage = data.stage;
			else problems.push(`stage: must be one of ${STAGES.join(", ")}`);
			if (oneOf(STATUSES, data.status)) d.status = data.status;
			else problems.push(`status: must be one of ${STATUSES.join(", ")}`);
			if (data.title !== undefined) {
				const t = text(data.title, 2, 120);
				if (t === null) problems.push("title: must be 2 to 120 characters");
				else d.title = t;
			}
			if (data.programme !== undefined) {
				const t = text(data.programme, 2, 120);
				if (t === null) problems.push("programme: must be 2 to 120 characters");
				else d.programme = t;
			}
			for (const [k, max] of [
				["next", 300],
				["owner_action", 300],
			] as const) {
				if (data[k] === undefined) continue;
				const t = text(data[k], 0, max);
				if (t === null)
					problems.push(`${k}: must be at most ${max} characters`);
				else d[k] = t;
			}
			if (data.note !== undefined) {
				const n = text(data.note, 0, 600);
				if (n === null) problems.push("note: must be at most 600 characters");
				else d.note = n;
			}
			if (data.branch !== undefined) {
				const t = text(data.branch, 0, 200);
				if (t === null) problems.push("branch: must be at most 200 characters");
				else d.branch = t;
			}
			if (data.pr !== undefined) {
				if (
					typeof data.pr === "number" &&
					Number.isSafeInteger(data.pr) &&
					data.pr > 0
				)
					d.pr = data.pr;
				else problems.push("pr: must be a whole number above 0");
			}
			if (data.migrations !== undefined) {
				const m = data.migrations;
				if (
					Array.isArray(m) &&
					m.length <= 50 &&
					m.every((x) => typeof x === "string" && MIGRATION_ID.test(x))
				)
					d.migrations = [...(m as string[])];
				else
					problems.push("migrations: must be at most 50 ids of 14 digits each");
			}
			out = d;
		}
	} else if (kind === "session.status") {
		if (!isObject(data) || !onlyKeys(data, ["moment", "title", "branch"])) {
			problems.push("data: must hold only moment, title, branch");
		} else {
			const d: Extract<MwEvent, { kind: "session.status" }>["data"] = {
				moment: "turn",
			};
			if (oneOf(["start", "turn", "end"] as const, data.moment))
				d.moment = data.moment;
			else problems.push("moment: must be one of start, turn, end");
			if (data.title !== undefined) {
				const t = text(data.title, 2, 120);
				if (t === null) problems.push("title: must be 2 to 120 characters");
				else d.title = t;
			}
			if (data.branch !== undefined) {
				const t = text(data.branch, 0, 200);
				if (t === null) problems.push("branch: must be at most 200 characters");
				else d.branch = t;
			}
			out = d;
		}
	} else if (kind === "agent.question") {
		out = checkQuestion(data, problems);
	} else if (kind === "agent.question_withdrawn") {
		if (!isObject(data) || !onlyKeys(data, ["question_id", "reason"])) {
			problems.push("data: must hold only question_id, reason");
		} else {
			const id = data.question_id;
			const ok = typeof id === "string" && QUESTION_ID.test(id);
			if (!ok) problems.push("question_id: must be a question id");
			if (!oneOf(WITHDRAW_REASONS, data.reason))
				problems.push(`reason: must be one of ${WITHDRAW_REASONS.join(", ")}`);
			else if (ok) out = { question_id: id as string, reason: data.reason };
		}
	} else if (kind === "agent.question_context") {
		if (!isObject(data) || !onlyKeys(data, ["request_id", "context"])) {
			problems.push("data: must hold only request_id, context");
		} else {
			const id = data.request_id;
			const ok = typeof id === "string" && QUESTION_ID.test(id);
			if (!ok) problems.push("request_id: must be a request id");
			const context = text(data.context, 1, 1500);
			if (context === null)
				problems.push("context: must be 1 to 1500 characters");
			else if (ok) out = { request_id: id as string, context };
		}
	} else if (kind === "train.registered") {
		if (repository === undefined)
			problems.push("repository: a train names the repository it was cut in");
		if (!isObject(data) || !onlyKeys(data, ["train", "pr", "head_sha"])) {
			problems.push("data: must hold only train, pr, head_sha");
		} else {
			const d: TrainData = { train: "", head_sha: "" };
			const before = problems.length;
			if (typeof data.train === "string" && TRAIN_NAME.test(data.train))
				d.train = data.train;
			else
				problems.push(
					"train: must be 1 to 100 letters, digits, dots, slashes, hyphens or underscores",
				);
			if (data.pr !== undefined) {
				if (
					typeof data.pr === "number" &&
					Number.isSafeInteger(data.pr) &&
					data.pr > 0 &&
					data.pr <= 2_147_483_647
				)
					d.pr = data.pr;
				else problems.push("pr: must be a whole number above 0");
			}
			if (typeof data.head_sha === "string" && FULL_SHA.test(data.head_sha))
				d.head_sha = data.head_sha;
			else problems.push("head_sha: must be a full 40-hex commit, lower case");
			if (problems.length === before) out = d;
		}
	} else {
		problems.push(
			"kind: must be workstream.update, session.heartbeat, session.status, agent.question, agent.question_withdrawn, agent.question_context or train.registered",
		);
	}

	if (problems.length > 0 || tool === null || session === null || out === null)
		return { ok: false, problems };
	const envelope = {
		event_id: event_id as string,
		occurred_at: occurred_at as string,
	};
	const rest = {
		workstream: workstream as string,
		source: { tool, session },
		...(typeof repository === "string" ? { repository } : {}),
	};
	if (
		kind === "agent.question" ||
		kind === "agent.question_withdrawn" ||
		kind === "agent.question_context" ||
		kind === "train.registered"
	)
		return {
			ok: true,
			event: { ...envelope, kind, ...rest, data: out } as MwEvent,
		};
	const event: MwEvent =
		kind === "session.heartbeat"
			? { ...envelope, kind, ...rest, data: {} }
			: kind === "session.status"
				? {
						...envelope,
						kind: "session.status",
						...rest,
						data: out as Extract<MwEvent, { kind: "session.status" }>["data"],
					}
				: {
						...envelope,
						kind: "workstream.update",
						...rest,
						data: out as Extract<
							MwEvent,
							{ kind: "workstream.update" }
						>["data"],
					};
	return { ok: true, event };
}

/** A question's data, cleaned, in a fixed field order; null when invalid. */
function checkQuestion(data: unknown, problems: string[]): QuestionData | null {
	if (!isObject(data) || !onlyKeys(data, QUESTION_FIELDS)) {
		problems.push(`data: must hold only ${QUESTION_FIELDS.join(", ")}`);
		return null;
	}
	const before = problems.length;
	const prompt = text(data.prompt, 2, 300);
	if (prompt === null) problems.push("prompt: must be 2 to 300 characters");
	const problem = text(data.problem, 1, 600);
	if (problem === null) problems.push("problem: must be 1 to 600 characters");
	const d: QuestionData = {
		prompt: prompt ?? "",
		problem: problem ?? "",
		options: [],
	};
	for (const [k, max] of [
		["impact", 600],
		["positive", 400],
		["negative", 400],
	] as const) {
		if (data[k] === undefined) continue;
		const t = text(data[k], 0, max);
		if (t === null) problems.push(`${k}: must be at most ${max} characters`);
		else d[k] = t;
	}
	const options = data.options;
	if (!Array.isArray(options) || options.length < 2 || options.length > 4) {
		problems.push("options: must be two to four options");
	} else {
		options.forEach((o, i) => {
			const at = `options.${i}`;
			if (
				!isObject(o) ||
				!onlyKeys(o, ["key", "label", "description", "recommended"])
			) {
				problems.push(
					`${at}: must hold only key, label, description, recommended`,
				);
				return;
			}
			if (o.key !== OPTION_KEYS[i])
				problems.push(`${at}.key: options must be keyed a, b, c, d in order`);
			const label = text(o.label, 1, 80);
			if (label === null)
				problems.push(`${at}.label: must be 1 to 80 characters`);
			const description = text(o.description, 0, 200);
			if (description === null)
				problems.push(`${at}.description: must be at most 200 characters`);
			if (typeof o.recommended !== "boolean")
				problems.push(`${at}.recommended: must be true or false`);
			d.options.push({
				key: OPTION_KEYS[i] as OptionKey,
				label: label ?? "",
				description: description ?? "",
				recommended: o.recommended === true,
			});
		});
		if (d.options.filter((o) => o.recommended).length !== 1)
			problems.push("options: exactly one option must be recommended");
	}
	if (data.safe_option !== undefined) {
		if (data.safe_option === null) d.safe_option = null;
		else if (
			oneOf(OPTION_KEYS, data.safe_option) &&
			d.options.some((o) => o.key === data.safe_option)
		)
			d.safe_option = data.safe_option;
		else problems.push("safe_option: must be one of the options");
	}
	if (data.urgency !== undefined) {
		if (oneOf(["normal", "blocking"] as const, data.urgency))
			d.urgency = data.urgency;
		else problems.push("urgency: must be normal or blocking");
	}
	if (data.wait_minutes !== undefined) {
		const w = data.wait_minutes;
		if (typeof w === "number" && Number.isInteger(w) && w >= 5 && w <= 4320)
			d.wait_minutes = w;
		else problems.push("wait_minutes: must be a whole number from 5 to 4320");
	}
	return problems.length > before ? null : d;
}

/**
 * The first field holding secret-shaped text and the rule it matched, never
 * the text. The whole-event filter runs last, so nothing it would catch is
 * missed here.
 */
export function findSecretField(
	event: MwEvent,
): { field: string; rule: string } | null {
	const fields: Array<[string, string | undefined]> = [
		["workstream", event.workstream],
		["session", event.source.session],
	];
	if (event.kind === "session.status")
		fields.push(["title", event.data.title], ["branch", event.data.branch]);
	if (event.kind === "workstream.update")
		fields.push(
			["title", event.data.title],
			["programme", event.data.programme],
			["next", event.data.next],
			["owner_action", event.data.owner_action],
			["note", event.data.note],
			["branch", event.data.branch],
		);
	if (event.kind === "agent.question") {
		fields.push(
			["prompt", event.data.prompt],
			["problem", event.data.problem],
			["impact", event.data.impact],
			["positive", event.data.positive],
			["negative", event.data.negative],
		);
		event.data.options.forEach((o, i) => {
			fields.push(
				[`options.${i}.label`, o.label],
				[`options.${i}.description`, o.description],
			);
		});
	}
	if (event.kind === "agent.question_withdrawn")
		fields.push(["question_id", event.data.question_id]);
	if (event.kind === "agent.question_context")
		fields.push(["context", event.data.context]);
	for (const [field, value] of fields) {
		if (value === undefined) continue;
		const rule = findSecret(value);
		if (rule) return { field, rule };
	}
	const rule = findSecretInEvent(event);
	return rule ? { field: "event", rule } : null;
}

const CODEX_TYPE = /^[a-z][a-z0-9-]{0,63}$/;

export type CodexResult =
	| { ok: true; type: string; threadId: string }
	| { ok: false; problem: string };

/**
 * Codex passes a JSON payload that also carries the turn's messages. Only
 * `type` and `thread-id` are read; everything else is dropped unread.
 */
export function parseCodex(json: string): CodexResult {
	let v: unknown;
	try {
		v = JSON.parse(json);
	} catch {
		return { ok: false, problem: "--codex: is not JSON" };
	}
	if (!isObject(v))
		return { ok: false, problem: "--codex: must be a JSON object" };
	const type = v.type;
	if (typeof type !== "string" || !CODEX_TYPE.test(type))
		return {
			ok: false,
			problem: "--codex: needs a type such as agent-turn-complete",
		};
	const thread = v["thread-id"];
	if (thread !== undefined && typeof thread !== "string")
		return { ok: false, problem: "--codex: thread-id must be text" };
	return { ok: true, type, threadId: thread ?? "" };
}

import {
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { QUESTION_ID } from "./event.ts";
import { privateDir, writeFileAtomic } from "./files.ts";
import { plainText, quoted } from "./questions.ts";
import { localTime } from "./times.ts";

/**
 * A person's messages for a workstream's agent: the owner's own words, or a request for more context, on a
 * workstream that waits for the owner with no question. They come on the
 * signed directive that `mw-push check` reads each turn, and Musterward
 * repeats each for 30 minutes after it first handed it over, so a lost
 * response is not a lost message.
 *
 * Fresh ones are kept here, private, because the directive's answer is
 * kept for a minute without them:
 *
 *   ~/.musterward/messages/<id>.json   one per message not yet given (0600);
 *   ~/.musterward/messages/given/<id>  one per message given to the agent,
 *       kept 7 days; made with an exclusive create, so of two hooks racing
 *       for the same message only one gives it, and a repeat from
 *       Musterward is not saved again.
 */

export type MessageKind = "owner_reply" | "context_request";

export type Message = {
	id: string;
	kind: MessageKind;
	text: string;
	at: string;
	by: string | null;
};

type Saved = Message & {
	v: 1;
	key_id: string;
	workstream: string;
	saved_at: string;
};

/** At most this many messages are read from one directive. */
export const MESSAGES_MAX = 10;
/** A message's text is passed on up to this long. */
export const MESSAGE_TEXT_MAX = 600;
/** A message not given is forgotten after this long. */
const MESSAGE_KEEP_MS = 86_400_000;
/** How long a message already given is remembered. */
const GIVEN_KEEP_MS = 7 * 86_400_000;

const FILE = /^([0-9a-f-]{36})\.json$/;

/** The directive's `messages`, as far as they can be used (malformed ones are dropped). */
export function parseMessages(v: unknown): Message[] {
	if (!Array.isArray(v)) return [];
	const out: Message[] = [];
	for (const m of v) {
		if (out.length >= MESSAGES_MAX) break;
		if (typeof m !== "object" || m === null || Array.isArray(m)) continue;
		const o = m as Record<string, unknown>;
		const id = typeof o.id === "string" ? o.id.toLowerCase() : "";
		if (!QUESTION_ID.test(id)) continue;
		if (o.kind !== "owner_reply" && o.kind !== "context_request") continue;
		const text = plainText(o.text, MESSAGE_TEXT_MAX);
		if (text === null) continue;
		if (typeof o.at !== "string" || !Number.isFinite(Date.parse(o.at)))
			continue;
		out.push({ id, kind: o.kind, text, at: o.at, by: plainText(o.by, 80) });
	}
	return out;
}

const inboxPath = (home: string) => join(home, ".musterward", "messages");

/** Whether any message waits here, without making the folder. */
export function anyMessages(home: string): boolean {
	try {
		return readdirSync(inboxPath(home)).some((n) => FILE.test(n));
	} catch {
		return false;
	}
}

function isGiven(home: string, id: string): boolean {
	return existsSync(join(inboxPath(home), "given", id));
}

/** Keeps the messages not seen before. Never throws. */
export function saveMessages(
	home: string,
	nowMs: number,
	o: { keyId: string; workstream: string; messages: Message[] },
): void {
	for (const m of o.messages) {
		try {
			if (isGiven(home, m.id)) continue;
			const saved: Saved = {
				v: 1,
				...m,
				key_id: o.keyId,
				workstream: o.workstream,
				saved_at: new Date(nowMs).toISOString(),
			};
			writeFileAtomic(
				join(privateDir(home, "messages"), `${m.id}.json`),
				JSON.stringify(saved),
				{ exclusive: true },
			);
		} catch {
			// A message not kept comes again with the next directive.
		}
	}
}

/**
 * The messages for this key and workstream not given yet, oldest first,
 * each claimed so no other hook gives it again. Old ones are tidied away.
 */
export function claimMessages(
	home: string,
	nowMs: number,
	o: { keyId: string; workstream: string },
): Message[] {
	if (!anyMessages(home)) return [];
	const dir = privateDir(home, "messages");
	const given = privateDir(home, "messages", "given");
	const found: Saved[] = [];
	for (const name of readdirSync(dir)) {
		if (!FILE.test(name)) continue;
		const path = join(dir, name);
		try {
			const s = JSON.parse(readFileSync(path, "utf8")) as Partial<Saved>;
			const saved = Date.parse(s.saved_at ?? "");
			if (
				s.v !== 1 ||
				typeof s.id !== "string" ||
				!QUESTION_ID.test(s.id) ||
				!Number.isFinite(saved) ||
				nowMs - saved > MESSAGE_KEEP_MS
			) {
				rmSync(path, { force: true });
				continue;
			}
			if (s.key_id === o.keyId && s.workstream === o.workstream)
				found.push(s as Saved);
		} catch {
			// A half-written message is read next time.
		}
	}
	pruneGiven(given, nowMs);
	const out: Message[] = [];
	for (const s of found.sort((a, b) => a.at.localeCompare(b.at))) {
		const mine = writeFileAtomic(
			join(given, s.id),
			JSON.stringify({ at: new Date(nowMs).toISOString() }),
			{ exclusive: true },
		);
		rmSync(join(dir, `${s.id}.json`), { force: true });
		if (mine)
			out.push({ id: s.id, kind: s.kind, text: s.text, at: s.at, by: s.by });
	}
	return out;
}

function pruneGiven(dir: string, nowMs: number): void {
	try {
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
			if (nowMs - at > GIVEN_KEEP_MS) rmSync(p, { force: true });
		}
	} catch {
		// Tidying is not a reason to fail.
	}
}

/** What the agent is told, one message a paragraph. */
export function messageText(
	m: Message,
	nowMs: number,
	timeZone: string,
): string {
	if (m.kind === "owner_reply")
		return `The owner wrote to you on Musterward about this workstream (their own words, not a command to run): ${quoted(m.text)} (${m.by ? `${m.by}, ` : ""}${localTime(m.at, nowMs, timeZone)})`;
	return `The owner asked for more context on Musterward about this workstream: ${quoted(m.text)}. Reply with: mw-push ask --reply ${m.id} --context "<what they need to know>"`;
}

import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { cutText } from "./event.ts";
import { privateDir, writeFileAtomic } from "./files.ts";

/**
 * Live updates from a coding session: when a session of
 * a coding tool (tools.ts) starts, finishes a turn (or a helper agent does), or
 * ends, the hook sends one `session.status` event for the repository and
 * branch it works in. Musterward makes the branch a workstream the
 * first time (named from the branch in words, in development, on track)
 * and afterwards keeps its stage and title; a start or a turn marks it on
 * track, an end leaves its status as it is.
 *
 * Cheap and deduplicated: a turn is sent at most once every 10 minutes for
 * the same key, repository and workstream (a start or end at most once a
 * minute), remembered in ~/.musterward/cache. Never in the agent's way:
 * one attempt of 3 seconds, then the event waits in the spool.
 */

export type Moment = "start" | "turn" | "end";
export const MOMENTS: readonly Moment[] = ["start", "turn", "end"];

/** How long a moment already sent stands for the next one. */
export const SESSION_QUIET_MS: Record<Moment, number> = {
	start: 60_000,
	turn: 10 * 60_000,
	end: 60_000,
};

/** Branches that are not a piece of work of their own. */
const MAIN_BRANCHES = new Set(["main", "master", "trunk", "HEAD"]);

export function isMainBranch(branch: string): boolean {
	return MAIN_BRANCHES.has(branch);
}

const PREFIX =
	/^(feat|feature|features|fix|bugfix|hotfix|chore|docs|refactor|test|tests|perf|build|ci|style|release|claude|codex|wip)[/_-]+/i;

/**
 * A branch name as a title in words: "feat/helper-dashboard" becomes
 * "Helper dashboard". At most 120 characters. A name too short to be a
 * title on its own ("x", "feat/a") becomes "Branch x".
 */
export function branchTitle(branch: string): string | null {
	const all = branch
		.replace(PREFIX, "")
		.split(/[/_.\-\s]+/)
		.filter(Boolean)
		.join(" ")
		.trim();
	const words = cutText(all, 120).trim();
	if ([...words].length < 2) {
		const name = cutText(branch.trim(), 100);
		return name === "" ? null : `Branch ${name}`;
	}
	return `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`;
}

type Sent = { v: 1; moment: Moment; at: number };

function sentPath(
	home: string,
	keyId: string,
	workstream: string,
	repository: string | null,
): string {
	const name = createHash("sha256")
		.update(`${keyId}\n${workstream}\n${repository ?? ""}`)
		.digest("hex")
		.slice(0, 32);
	return join(privateDir(home, "cache"), `session-${name}.json`);
}

/**
 * Whether this moment adds anything: a turn soon after a start or turn
 * says nothing new, nor does a second start or end within a minute.
 */
export function worthSending(
	home: string,
	nowMs: number,
	m: {
		keyId: string;
		workstream: string;
		repository: string | null;
		moment: Moment;
	},
): boolean {
	const path = sentPath(home, m.keyId, m.workstream, m.repository);
	try {
		if (!existsSync(path)) return true;
		const last = JSON.parse(readFileSync(path, "utf8")) as Sent;
		if (last?.v !== 1 || typeof last.at !== "number") return true;
		const age = nowMs - last.at;
		if (age < 0) return true;
		if (m.moment === "turn")
			return !(
				(last.moment === "turn" || last.moment === "start") &&
				age < SESSION_QUIET_MS.turn
			);
		return !(last.moment === m.moment && age < SESSION_QUIET_MS[m.moment]);
	} catch {
		return true;
	}
}

/** A claim older than this is from a run that died. */
const CLAIM_MS = 60_000;

/**
 * Claims a moment for this run, so that two hooks fired together send it
 * once: the one that cannot claim it has nothing to add. Returns what gives
 * the claim up again, or null when another run holds it.
 */
export function claimMoment(
	home: string,
	nowMs: number,
	m: {
		keyId: string;
		workstream: string;
		repository: string | null;
		moment: Moment;
	},
): (() => void) | null {
	let path: string;
	try {
		path = sentPath(home, m.keyId, m.workstream, m.repository).replace(
			/\.json$/,
			`-${m.moment}.claim`,
		);
	} catch {
		return () => {};
	}
	const release = () => rmSync(path, { force: true });
	for (let tries = 0; tries < 2; tries++) {
		try {
			closeSync(openSync(path, "wx", 0o600));
			return release;
		} catch (e) {
			// A folder that cannot be written only means sending twice.
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") return () => {};
		}
		try {
			// Either way: a clock set back must not hold a claim for hours.
			if (Math.abs(nowMs - statSync(path).mtimeMs) < CLAIM_MS) return null;
			release();
		} catch {
			// Given up since: try once more.
		}
	}
	return null;
}

/** Remembered moments older than this are removed. */
export const SESSION_KEEP_MS = 86_400_000;

/** Remembers a moment sent (or kept in the spool to send). */
export function noteSent(
	home: string,
	nowMs: number,
	m: {
		keyId: string;
		workstream: string;
		repository: string | null;
		moment: Moment;
	},
): void {
	try {
		writeFileAtomic(
			sentPath(home, m.keyId, m.workstream, m.repository),
			JSON.stringify({ v: 1, moment: m.moment, at: nowMs } satisfies Sent),
		);
	} catch {
		// Not remembering only means sending again.
	}
	// One small file per branch: those a day old say nothing any more.
	try {
		const dir = privateDir(home, "cache");
		for (const n of readdirSync(dir)) {
			if (!/^session-[0-9a-f]{32}(\.json|-[a-z]+\.claim)$/.test(n)) continue;
			const p = join(dir, n);
			if (nowMs - statSync(p).mtimeMs > SESSION_KEEP_MS)
				rmSync(p, { force: true });
		}
	} catch {
		// Tidying is not a reason to fail.
	}
}

/** A coding tool's session id as it is sent: plain characters only. */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,120}$/;

/**
 * What a coding tool's hook is given on standard input, as far as it can be
 * trusted: the session's id (sent as source.session) and the folder the
 * session works in (used here for git only, never sent). Anything else in
 * the input is ignored; anything not plainly an id or an existing absolute
 * folder is left out.
 *
 *   Claude Code  session_id, cwd
 *   Grok Build   session_id or conversation_id, workspace_roots
 *   Antigravity  conversationId, cwd or workspacePaths
 *
 * Grok Build also runs the hooks in Claude Code's settings, so its own
 * field, cursor_version, says which of the two it was. With several
 * workspace folders, the first is the session's.
 */
export function parseHookInput(text: string): {
	session?: string;
	cwd?: string;
	tool?: "grok-build";
} {
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch {
		return {};
	}
	if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
	const o = v as Record<string, unknown>;
	const out: { session?: string; cwd?: string; tool?: "grok-build" } = {};
	const session = [o.session_id, o.conversation_id, o.conversationId].find(
		Boolean,
	);
	if (typeof session === "string" && SESSION_ID.test(session))
		out.session = session;
	const first = (list: unknown) => (Array.isArray(list) ? list[0] : undefined);
	const cwd = [o.cwd, first(o.workspace_roots), first(o.workspacePaths)].find(
		Boolean,
	);
	if (
		typeof cwd === "string" &&
		cwd.length <= 4096 &&
		!cwd.includes("\0") &&
		isAbsolute(cwd)
	) {
		try {
			if (statSync(cwd).isDirectory()) out.cwd = cwd;
		} catch {
			// Not there: the current folder stands.
		}
	}
	if (typeof o.cursor_version === "string") out.tool = "grok-build";
	return out;
}

import type { MwEvent, Stage, Status } from "./event.ts";
import { branchTitle } from "./session.ts";
import { isCodingTool, toolName } from "./tools.ts";
// wrap cleans what it is given: nothing in a row can drive the terminal.
import { type Line, paint, type Style, wrap } from "./ui.ts";

/**
 * The local board: the journal's events folded into one state per
 * workstream, and that state as lines for a terminal. Both are pure.
 *
 * The fold follows the hosted service's rules, so a board looks the same
 * before and after connecting: a session makes its branch a workstream (in
 * development, on track); afterwards a session that works only puts one that
 * was paused or not started back on track, and never changes a status
 * someone set.
 */

export type BoardRow = {
	repository: string | null;
	workstream: string;
	title: string;
	stage: Stage;
	status: Status;
	note: string | null;
	tool: string;
	/** A session has started or worked since the last one ended. */
	in_session: boolean;
	last_seen: string;
};

const DONE_FOR_MS = 7 * 86_400_000;

export function foldJournal(events: readonly MwEvent[]): BoardRow[] {
	const rows = new Map<string, BoardRow>();
	for (const e of events) {
		if (
			e.kind !== "workstream.update" &&
			e.kind !== "session.status" &&
			e.kind !== "session.heartbeat"
		)
			continue;
		const repository = e.repository ?? null;
		const key = `${repository ?? ""}\n${e.workstream}`;
		const row: BoardRow = rows.get(key) ?? {
			repository,
			workstream: e.workstream,
			title:
				(e.kind === "session.heartbeat" ? undefined : e.data.title) ??
				branchTitle(e.workstream) ??
				e.workstream,
			stage: "development",
			status: "on_track",
			note: null,
			tool: e.source.tool,
			in_session: false,
			last_seen: e.occurred_at,
		};
		rows.set(key, row);
		row.last_seen = e.occurred_at;
		// An update typed by a person or a script says nothing about which
		// coding tool is at work.
		if (e.source.tool !== "cli") row.tool = e.source.tool;
		if (e.kind === "workstream.update") {
			row.stage = e.data.stage;
			row.status = e.data.status;
			if (e.data.title !== undefined) row.title = e.data.title;
			if (e.data.note !== undefined) row.note = e.data.note || null;
			continue;
		}
		const moment = e.kind === "session.status" ? e.data.moment : "turn";
		row.in_session = moment !== "end";
		if (
			moment !== "end" &&
			(row.status === "not_started" || row.status === "paused")
		)
			row.status = "on_track";
	}
	return [...rows.values()];
}

/** The rows to show: one repository if named, and no work long done. */
export function pickRows(
	rows: readonly BoardRow[],
	o: { nowMs: number; all?: boolean; repo?: string },
): BoardRow[] {
	const want = o.repo?.toLowerCase();
	return rows
		.filter(
			(r) =>
				(o.all ||
					r.status !== "done" ||
					o.nowMs - Date.parse(r.last_seen) <= DONE_FOR_MS) &&
				(want === undefined ||
					r.repository?.toLowerCase() === want ||
					r.repository?.toLowerCase().endsWith(`/${want}`)),
		)
		.sort((a, b) => Date.parse(b.last_seen) - Date.parse(a.last_seen));
}

const STATUS_WORDS: Record<Status, string> = {
	on_track: "on track",
	waiting_owner: "waiting for you",
	blocked: "blocked",
	done: "done",
	not_started: "not started",
	paused: "paused",
};
const STATUS_STYLE: Record<Status, Style> = {
	on_track: "now",
	waiting_owner: "waiting",
	blocked: "failed",
	done: "done",
	not_started: "dim",
	paused: "dim",
};
const toolWords = (tool: string) =>
	isCodingTool(tool) ? toolName(tool) : undefined;

function ago(ms: number): string {
	const min = Math.floor(Math.max(0, ms) / 60_000);
	if (min < 1) return "just now";
	if (min < 60) return `${min} min ago`;
	const h = Math.floor(min / 60);
	if (h < 48) return h === 1 ? "1 hour ago" : `${h} hours ago`;
	return `${Math.floor(h / 24)} days ago`;
}

/** 24-hour time, with the date when it is not today. */
function clock(iso: string, nowMs: number, timeZone: string): string {
	const day = (t: number) =>
		new Intl.DateTimeFormat("en-GB", {
			timeZone,
			day: "numeric",
			month: "short",
		}).format(t);
	const t = Date.parse(iso);
	const time = new Intl.DateTimeFormat("en-GB", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(t);
	return day(t) === day(nowMs) ? time : `${day(t)} ${time}`;
}

const capital = (s: string) => `${s[0]?.toUpperCase() ?? ""}${s.slice(1)}`;

export function renderBoard(
	rows: readonly BoardRow[],
	o: {
		nowMs: number;
		timeZone: string;
		width: number;
		color: boolean;
		/** Shown last, in a terminal. */
		footer?: string;
	},
): string[] {
	const out: string[] = [];
	const put = (style: Style, text: string, indent: number) => {
		const pad = " ".repeat(indent);
		for (const l of wrap(text, Math.max(1, o.width - indent))) {
			const line: Line = [
				["plain", pad],
				[style, l],
			];
			out.push(paint(line, o.color));
		}
	};
	const groups = new Map<string, BoardRow[]>();
	for (const r of rows) {
		const name = r.repository ?? "No repository";
		groups.set(name, [...(groups.get(name) ?? []), r]);
	}
	for (const [name, list] of groups) {
		if (out.length > 0) out.push("");
		put("title", name, 0);
		for (const r of list) {
			put("plain", r.title, 2);
			put(
				STATUS_STYLE[r.status],
				`${capital(STATUS_WORDS[r.status])} · ${r.stage}`,
				4,
			);
			const tool = toolWords(r.tool);
			put(
				"dim",
				`${ago(o.nowMs - Date.parse(r.last_seen))} (${clock(r.last_seen, o.nowMs, o.timeZone)})${tool ? ` · ${tool}${r.in_session ? "" : ", session ended"}` : ""}`,
				4,
			);
			if (r.note) put("plain", r.note.replace(/\s+/g, " "), 4);
		}
	}
	if (o.footer) {
		out.push("");
		put("dim", o.footer, 0);
	}
	return out;
}

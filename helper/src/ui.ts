import { existsSync, openSync } from "node:fs";
import { ReadStream } from "node:tty";

/**
 * What a person sees while the helper works in their terminal: clear
 * instructions, and a dashboard of the steps, the progress and any question,
 * which stays at the top while the commands that run are listed below it.
 *
 * Two ways to show the same thing:
 *
 *   * TerminalUi, in a real terminal: the dashboard (title, the steps with
 *     a mark and a word for each state, a progress bar with counts, the
 *     current step in plain words, the next thing the person must decide,
 *     and any question, boxed, with what Enter alone means) is pinned to
 *     the top rows; the rows below are a scrolling region (DECSTBM,
 *     ESC [ top ; bottom r) where the helper's activity lines run, dimmed.
 *     Nothing animates. On close, Ctrl-C or exit the region, cursor and
 *     input mode are put back; on a resize the dashboard is drawn again at
 *     the new size.
 *   * PlainUi, everywhere else (output not a terminal, TERM=dumb or unset,
 *     NO_COLOR, CI, MW_PLAIN, --plain, or a window too small): the steps
 *     listed first, then one line as each starts and ends, questions set
 *     apart with the default in words. No escape codes, no redrawing: what
 *     screen readers, logs and pipes read well.
 *
 * Both only show what they are given; every line also goes where it went
 * before (the activity log is unchanged). Text from outside (a computer
 * name, a server's words) is stripped of control characters before it is
 * written, so it cannot move the cursor or change the terminal.
 */

export type TaskState =
	| "todo"
	| "now"
	| "done"
	| "failed"
	| "skipped"
	| "waiting";

export type Task = {
	id: string;
	label: string;
	state: TaskState;
	note?: string | undefined;
};

export type Question = {
	/** What the person is deciding, in a few words. */
	title?: string;
	/** What it means, line by line. */
	lines?: string[];
	/** The question itself, ending with a question mark. */
	question: string;
	/** What Enter alone means. */
	default: boolean;
};

export type Choice = {
	title?: string;
	lines?: string[];
	question: string;
	options: string[];
	/** What Enter alone means, in words ("none of these"). */
	none: string;
};

export type Prompt =
	| ({ kind: "yesno" } & Required<Pick<Question, "question" | "default">> &
			Pick<Question, "title"> & { lines: string[] })
	| ({ kind: "choose" } & Omit<Choice, "lines"> & { lines: string[] });

export type DashState = {
	title: string;
	tasks: Task[];
	now: string | null;
	next: string | null;
	prompt: Prompt | null;
	count: { done: number; total: number | null; unit: string } | null;
	/** What has been typed for the question so far. */
	input: string;
	/** A word about the last answer typed, when it was not understood. */
	hint?: string | null;
	/** The first option shown, when a list is longer than the box. */
	scroll?: number;
};

export interface Ui {
	readonly mode: "dashboard" | "plain";
	/** Whether someone can answer here (a terminal to read from). */
	readonly interactive: boolean;
	/** The title and the steps, in order; a step may start already done. */
	plan(
		title: string,
		tasks: Array<{
			id: string;
			label: string;
			state?: TaskState;
			note?: string;
		}>,
	): void;
	/** Adds a step at the end (a step Musterward asked for). */
	add(task: { id: string; label: string }): void;
	start(id: string, now?: string): void;
	done(id: string, note?: string): void;
	fail(id: string, note?: string): void;
	skip(id: string, note?: string): void;
	/** Waiting on someone else (an approval in the portal). */
	wait(id: string, now?: string): void;
	now(text: string | null): void;
	/** The next thing the person must decide or do; null when nothing. */
	next(text: string | null): void;
	/** Counts inside the current step ("182 of 401 updates"). */
	count(done: number, total: number | null, unit: string): void;
	/** A line of detail (a command, a file, a request): dimmed, scrolling. */
	log(line: string): void;
	/** A line to read. */
	say(line: string): void;
	/** A yes or no; null when there is nobody to ask. */
	ask(q: Question): Promise<boolean | null>;
	/** One of a list, by index; null for none (or nobody to ask). */
	choose(c: Choice): Promise<number | null>;
	/** Puts the terminal back and says the last words. Safe to call twice. */
	close(final?: string[]): void;
}

const WORDS: Record<TaskState, string> = {
	done: "Done",
	now: "Now",
	todo: "To do",
	failed: "Failed",
	skipped: "Skipped",
	waiting: "Waiting",
};

const MARKS_UNICODE: Record<TaskState, string> = {
	done: "✓",
	now: "●",
	todo: "○",
	failed: "✗",
	skipped: "–",
	waiting: "◐",
};

const MARKS_ASCII: Record<TaskState, string> = {
	done: "[x]",
	now: "[>]",
	todo: "[ ]",
	failed: "[!]",
	skipped: "[-]",
	waiting: "[~]",
};

/** Scripts that never need a joiner or a chosen form, plain text among them. */
const PLAIN =
	"[\\p{ASCII}\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{Script=Inherited}\\p{Default_Ignorable_Code_Point}]";
const EMOJI = "\\p{Extended_Pictographic}\\p{Emoji_Modifier}";
/** Characters that choose how the one before them is drawn. */
const FORMS = "\\u180B-\\u180D\\u180F\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}";
/** The flags of England, Scotland and Wales are spelled in hidden letters. */
const FLAG =
	"\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}";
/** Where a hidden character is needed to write the text as it should look. */
const NEEDED = [
	FLAG,
	// A joiner behind a letter of a script that joins, or an emoji.
	`(?<=(?!${PLAIN})[\\p{L}\\p{M}${EMOJI}](?:(?!\\p{Default_Ignorable_Code_Point})\\p{M})*\\uFE0F?)[\\u200C\\u200D]`,
	// Persian sets its endings apart from a foreign word or a number.
	"\\u200C(?=\\p{Script=Arabic})",
	`(?<=(?!${PLAIN})[\\p{L}\\p{M}\\p{N}\\p{S}\\u3001\\u3002\\uFF01\\uFF0C\\uFF1A\\uFF1B\\uFF1F${EMOJI}])[${FORMS}]`,
	// A keycap, the Mongolian vowel separator, and half a Korean syllable.
	"(?<=[0-9#*])[\\uFE0E\\uFE0F](?=\\u20E3)",
	"(?<=\\p{Script=Mongolian})\\u180E(?=\\p{Script=Mongolian})",
	"\\u115F(?=[\\u1161-\\u11A7])|(?<=[\\u1100-\\u115E])\\u1160",
].join("|");
/**
 * Characters that reorder, hide or break a line without being controls, each
 * kept (as the first group) only where it is needed.
 */
const MISLEADING = new RegExp(
	`(${NEEDED})|[\\p{Default_Ignorable_Code_Point}\\u2028\\u2029\\u2800\\uFFF9-\\uFFFB]`,
	"gu",
);

/**
 * Text with every control character (C0, DEL, C1) made harmless, and every
 * character that would show a name as something else made visible.
 */
export function safeText(s: string): string {
	let out = "";
	for (const ch of s.replace(MISLEADING, (_, kept) => kept ?? "?")) {
		const c = ch.codePointAt(0) ?? 0;
		out += c < 0x20 || (c >= 0x7f && c < 0xa0) ? (c === 0x09 ? " " : "?") : ch;
	}
	return out;
}

/** The same, keeping the line breaks of a text of several lines. */
export function safeLines(s: string): string {
	return s.split("\n").map(safeText).join("\n");
}

const done = (t: Task) => t.state === "done" || t.state === "skipped";

/** Whether the helper shows its dashboard, or plain lines. */
export function uiMode(o: {
	env: Record<string, string | undefined>;
	stdoutTty: boolean;
	stderrTty: boolean;
	plain?: boolean;
	columns: number;
	rows: number;
}): "dashboard" | "plain" {
	const term = o.env.TERM ?? "";
	if (
		o.plain ||
		!o.stdoutTty ||
		!o.stderrTty ||
		term === "" ||
		term === "dumb" ||
		(o.env.NO_COLOR ?? "") !== "" ||
		(o.env.CI ?? "") !== "" ||
		(o.env.MW_PLAIN ?? "") !== "" ||
		o.columns < 40 ||
		o.rows < 12
	)
		return "plain";
	return "dashboard";
}

/** Whether box-drawing and tick marks are safe to print. */
export function unicodeOk(env: Record<string, string | undefined>): boolean {
	if (env.TERM === "linux") return false;
	const loc = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
	if (loc === "") return true;
	return /utf-?8/i.test(loc);
}

// ---------------------------------------------------------------------------
// The dashboard, as lines of styled segments (pure; tested on its own)
// ---------------------------------------------------------------------------

export type Style =
	| "plain"
	| "title"
	| "dim"
	| "done"
	| "now"
	| "failed"
	| "waiting"
	| "box"
	| "ask";
export type Line = Array<[Style, string]>;

/**
 * How many terminal columns a character takes: 0 for combining
 * marks and zero-width characters, 2 for East Asian wide and fullwidth
 * characters and most emoji, 1 otherwise. A small table, enough to keep a
 * line inside the window; not a full Unicode width implementation.
 */
export function cellWidth(ch: string): number {
	const c = ch.codePointAt(0) ?? 0;
	if (
		(c >= 0x300 && c <= 0x36f) ||
		(c >= 0x200b && c <= 0x200f) ||
		(c >= 0xfe00 && c <= 0xfe0f) ||
		c === 0x20e3
	)
		return 0;
	if (
		(c >= 0x1100 && c <= 0x115f) ||
		(c >= 0x2e80 && c <= 0xa4cf) ||
		(c >= 0xac00 && c <= 0xd7a3) ||
		(c >= 0xf900 && c <= 0xfaff) ||
		(c >= 0xfe30 && c <= 0xfe4f) ||
		(c >= 0xff00 && c <= 0xff60) ||
		(c >= 0xffe0 && c <= 0xffe6) ||
		(c >= 0x1f300 && c <= 0x1f64f) ||
		(c >= 0x1f680 && c <= 0x1f6ff) ||
		(c >= 0x1f900 && c <= 0x1f9ff) ||
		(c >= 0x20000 && c <= 0x3fffd)
	)
		return 2;
	return 1;
}

/** How many columns a string takes. */
export function textWidth(s: string): number {
	let n = 0;
	for (const ch of s) n += cellWidth(ch);
	return n;
}

/** The longest start of `s` that fits in `cols` columns. */
function fitStart(s: string, cols: number): string {
	let out = "";
	let n = 0;
	for (const ch of s) {
		const w = cellWidth(ch);
		if (n + w > cols) break;
		out += ch;
		n += w;
	}
	return out;
}

function cut(line: Line, width: number): Line {
	const out: Line = [];
	let left = Math.max(0, width);
	for (const [style, text] of line) {
		if (left <= 0) break;
		const t = safeText(text);
		const piece =
			textWidth(t) > left ? `${fitStart(t, Math.max(0, left - 1))}…` : t;
		out.push([style, piece]);
		left -= textWidth(piece);
	}
	return out;
}

function lengthOf(line: Line): number {
	return line.reduce((n, [, t]) => n + textWidth(t), 0);
}

/** Splits text into lines of at most `width` columns, at spaces. */
export function wrap(text: string, width: number): string[] {
	const out: string[] = [];
	let cur = "";
	for (const word of safeText(text).split(" ")) {
		if (cur === "") cur = word;
		else if (textWidth(cur) + 1 + textWidth(word) <= width) cur += ` ${word}`;
		else {
			out.push(cur);
			cur = word;
		}
		while (textWidth(cur) > width) {
			const head = fitStart(cur, width) || [...cur][0] || "";
			out.push(head);
			cur = cur.slice(head.length);
		}
	}
	if (cur !== "" || out.length === 0) out.push(cur);
	return out;
}

/**
 * A line of the log under the dashboard, wrapped at spaces to fit the
 * window (the terminal's own wrap would cut words in two).
 * It keeps its indent, and what follows is indented two more under it, or
 * not at all when that would leave under 10 columns. A word too long for
 * a line (a path, a URL) is never split here: it goes on a line of its
 * own, and the terminal's soft wrap keeps it whole for copying.
 */
function logLines(text: string, columns: number): string[] {
	const safe = safeText(text);
	const body = safe.trimStart();
	const lead = safe.slice(0, safe.length - body.length);
	const width = Math.max(1, columns - 1);
	if (textWidth(safe) <= width) return [safe];
	const more = textWidth(lead) + 2;
	const next = width - more >= 10 ? " ".repeat(more) : "";
	const out: string[] = [];
	let cur = lead;
	let empty = true;
	for (const word of body.split(" ")) {
		if (empty) {
			// Runs of spaces are kept inside a line, never at the start of one.
			if (word === "") continue;
			cur += word;
			empty = false;
		} else if (textWidth(cur) + 1 + textWidth(word) <= width) cur += ` ${word}`;
		else {
			out.push(cur.trimEnd());
			cur = next;
			empty = word === "";
			if (!empty) cur += word;
		}
	}
	// A break on trailing spaces leaves nothing after it: no empty row.
	if (!empty || out.length === 0) out.push(cur);
	return out;
}

function taskLine(t: Task, unicode: boolean): Line {
	const marks = unicode ? MARKS_UNICODE : MARKS_ASCII;
	const style: Style =
		t.state === "done"
			? "done"
			: t.state === "now"
				? "now"
				: t.state === "failed"
					? "failed"
					: t.state === "waiting"
						? "waiting"
						: "dim";
	return [
		[style, ` ${marks[t.state]} ${WORDS[t.state].padEnd(7)} `],
		[t.state === "todo" || t.state === "skipped" ? "dim" : "plain", t.label],
		...(t.note ? ([["dim", ` · ${t.note}`]] as Line) : []),
	];
}

/** Marks the line that says the explanation was cut (TerminalUi lists it). */
const CUT_NOTE = "more lines, listed below";

/**
 * The question's box in at most `maxLines` rows: the question,
 * how to answer and the answer line always; then as many options as fit
 * (a window that the arrow and page keys move, with how many more there
 * are); then the explanation, cut with a note when it does not fit. Null
 * when not even the question fits: the caller asks in plain lines instead.
 */
function promptBox(
	s: DashState,
	width: number,
	maxLines: number,
	unicode: boolean,
): Line[] | null {
	const p = s.prompt;
	if (!p) return [];
	const inner = Math.max(10, Math.min(width, 100) - 4);
	const [tl, tr, bl, br, h, v] = unicode
		? ["┌", "┐", "└", "┘", "─", "│"]
		: ["+", "+", "+", "+", "-", "|"];
	const question = wrap(p.question, inner).map((q): Line => [["ask", q]]);
	const how = wrap(
		p.kind === "yesno"
			? `Type y for yes or n for no, then press Enter. Enter alone means ${p.default ? "yes" : "no"}.`
			: `Type a number from 1 to ${p.options.length}, then press Enter. Enter alone means ${p.none}.`,
		inner,
	).map((l): Line => [["dim", l]]);
	const answer: Line[] = [
		...(s.hint ? [[["failed", s.hint]] as Line] : []),
		[
			["plain", "Your answer: "],
			["ask", s.input],
			["ask", unicode ? "▌" : "_"],
		],
	];
	let room = maxLines - 2 - question.length - how.length - answer.length;
	if (room < 0) return null;
	const title: Line[] = p.title && room > 0 ? [[["title", p.title]]] : [];
	room -= title.length;
	const options: Line[] = [];
	if (p.kind === "choose" && p.options.length > 0) {
		const n = p.options.length;
		const all = n <= room;
		const fit = all ? n : Math.max(1, room - 1);
		if (!all && room < 2) return null;
		const first = Math.max(0, Math.min(s.scroll ?? 0, n - fit));
		for (let i = first; i < first + fit; i++)
			options.push([["plain", `  ${i + 1}. ${p.options[i]}`]]);
		if (!all)
			options.push([
				[
					"dim",
					`  … ${n - fit} more (${first + 1} to ${first + fit} shown): ${unicode ? "↑ ↓" : "up, down"} or Page Up/Down to see them`,
				],
			]);
		room -= options.length;
	}
	const detail = p.lines.flatMap((l) =>
		wrap(l, inner - 2).map((w) => `  ${w}`),
	);
	const shownDetail: Line[] = [];
	if (detail.length <= room)
		for (const d of detail) shownDetail.push([["plain", d]]);
	else if (room > 0) {
		const shown = room - 1;
		for (const d of detail.slice(0, shown)) shownDetail.push([["plain", d]]);
		shownDetail.push([["dim", `  … and ${detail.length - shown} ${CUT_NOTE}`]]);
	}
	const body = [
		...title,
		...shownDetail,
		...question,
		...options,
		...how,
		...answer,
	];
	const label = " Your answer is needed ";
	const top: Line = [
		[
			"box",
			`${tl}${h}${label}${h.repeat(Math.max(0, inner + 1 - label.length))}${tr}`,
		],
	];
	const rows = body.map((l): Line => {
		const c = cut(l, inner);
		return [
			["box", `${v} `],
			...c,
			["plain", " ".repeat(Math.max(0, inner - lengthOf(c)))],
			["box", ` ${v}`],
		];
	});
	return [top, ...rows, [["box", `${bl}${h.repeat(inner + 2)}${br}`]]];
}

/**
 * The dashboard's lines for a terminal `width` wide and `height` high: at
 * most height - 4 rows, so at least three rows of activity show below it;
 * with too little room the finished steps fold into one line. While a
 * question is open the Now and Next lines give way to the question's box.
 * Null when a question does not fit at all (the caller asks in plain
 * lines); the result never needs more rows than the window has.
 */
export function renderDashboard(
	s: DashState,
	width: number,
	height: number,
	o: { unicode: boolean },
): Line[] | null {
	const w = Math.max(20, width - 1);
	const max = Math.max(4, height - 4);
	const total = s.tasks.length;
	const finished = s.tasks.filter(done).length;
	const head: Line[] = [
		[
			["title", "Musterward"],
			["dim", " · "],
			["title", s.title],
		],
	];
	const bar = Math.max(10, Math.min(30, w - 30));
	const filled = total === 0 ? 0 : Math.round((finished / total) * bar);
	const tail: Line[] = [
		[
			["dim", " "],
			["done", (o.unicode ? "█" : "#").repeat(filled)],
			["dim", (o.unicode ? "░" : ".").repeat(bar - filled)],
			["plain", ` ${finished} of ${total} steps done`],
		],
	];
	if (!s.prompt && (s.now || s.count)) {
		const count = s.count
			? `${s.count.done}${s.count.total === null ? "" : ` of ${s.count.total}`} ${s.count.unit}`
			: "";
		tail.push([
			["now", " Now: "],
			["plain", s.now ? `${s.now}${count ? ` (${count})` : ""}` : count],
		]);
	}
	if (!s.prompt && s.next) {
		// The one thing the person must do: up to three lines, the last cut
		// with … when there is more.
		const label = " Next for you: ";
		const lines = wrap(s.next, Math.max(10, w - label.length));
		const shown = lines.slice(0, 3);
		if (lines.length > 3) shown[2] = `${shown[2]} …`;
		shown.forEach((l, i) => {
			tail.push([
				["ask", i === 0 ? label : " ".repeat(label.length)],
				["plain", l],
			]);
		});
	}
	const boxRoom = Math.max(0, max - head.length - tail.length - 1);
	const box = promptBox(s, w, boxRoom, o.unicode);
	if (box === null) return null;
	let tasks = s.tasks.map((t) => taskLine(t, o.unicode));
	const room = Math.max(1, max - head.length - tail.length - box.length);
	if (tasks.length > room) {
		// Fold: the finished steps as one line, then the current and next ones.
		const firstOpen = s.tasks.findIndex((t) => !done(t));
		const open = s.tasks.slice(firstOpen === -1 ? total : firstOpen);
		const folded: Line[] = [];
		if (finished > 0 && room > 1)
			folded.push([
				["done", ` ${o.unicode ? "✓" : "[x]"} `],
				["dim", `${finished} ${finished === 1 ? "step" : "steps"} done`],
			]);
		const fits = Math.max(1, room - folded.length);
		const shown = open.slice(0, fits);
		tasks = [...folded, ...shown.map((t) => taskLine(t, o.unicode))];
		if (open.length > shown.length && fits > 1) {
			tasks = tasks.slice(0, tasks.length - 1);
			tasks.push([
				["dim", `   … ${open.length - shown.length + 1} more to do`],
			]);
		}
	}
	const all = [...head, ...tasks, ...tail, ...box];
	if (all.length > height - 2) return null;
	return all.map((l) => cut(l, w));
}

const SGR: Record<Style, string> = {
	plain: "",
	title: "\u001b[1m",
	dim: "\u001b[2m",
	done: "\u001b[32m",
	now: "\u001b[36m",
	failed: "\u001b[31m",
	waiting: "\u001b[33m",
	box: "\u001b[33m",
	ask: "\u001b[1m",
};

export function paint(line: Line, color: boolean): string {
	return line
		.map(([style, text]) =>
			color && SGR[style] ? `${SGR[style]}${text}\u001b[0m` : text,
		)
		.join("");
}

// ---------------------------------------------------------------------------
// In a terminal
// ---------------------------------------------------------------------------

/** What the dashboard writes to: a terminal's output stream. */
export type TtyOut = {
	write(s: string): unknown;
	columns: number;
	rows: number;
	on?(event: "resize", cb: () => void): unknown;
	off?(event: "resize", cb: () => void): unknown;
};

/** Keys from the person (raw mode while a question is open). */
export interface KeyInput {
	start(onData: (s: string) => void): void;
	stop(): void;
	setRaw(on: boolean): void;
}

const CSI = "\u001b[";
/** The smallest window the dashboard is drawn in. */
const MIN_COLUMNS = 40;
const MIN_ROWS = 12;

/** Plain lines of a question, for when the box cannot be drawn. */
function plainQuestion(p: Prompt): string[] {
	return [
		"",
		`Your answer is needed${p.title ? `: ${p.title}` : ""}`,
		...p.lines.map((l) => `  ${l}`),
		// The options before the question, so on a small window the question
		// and how to answer stay in view.
		...(p.kind === "choose" ? p.options.map((o, i) => `  ${i + 1}. ${o}`) : []),
		p.question,
		p.kind === "yesno"
			? `Type y for yes or n for no, then press Enter. Enter alone means ${p.default ? "yes" : "no"}.`
			: `Type a number from 1 to ${p.options.length}, then press Enter. Enter alone means ${p.none}.`,
	];
}

abstract class Steps {
	protected s: DashState = {
		title: "",
		tasks: [],
		now: null,
		next: null,
		prompt: null,
		count: null,
		input: "",
		hint: null,
	};

	protected abstract changed(): void;

	protected task(id: string): Task | undefined {
		return this.s.tasks.find((t) => t.id === id);
	}

	protected set(id: string, state: TaskState, note?: string): Task | undefined {
		const t = this.task(id);
		if (!t) return undefined;
		t.state = state;
		if (note !== undefined) t.note = safeText(note);
		return t;
	}
}

export class TerminalUi extends Steps implements Ui {
	readonly mode = "dashboard" as const;
	readonly #out: TtyOut;
	readonly #input: KeyInput | null;
	readonly #unicode: boolean;
	readonly #color: boolean;
	readonly #onInterrupt: () => void;
	readonly #onSuspend: () => void;
	#active = false;
	#closed = false;
	/** Drawing plain lines for now: the window is too small, or suspended. */
	#plain = false;
	#suspended = false;
	/** The question was printed as plain lines (#plain while it is open). */
	#printed = false;
	/** Whether a cut explanation was listed below already. */
	#listed = false;
	#raw = false;
	get interactive(): boolean {
		return this.#input !== null;
	}
	#header = 0;
	readonly #onResize = () => {
		if (!this.#active || this.#closed || this.#suspended) return;
		// Only the dashboard's rows are cleared; the activity
		// below stays where it is.
		let w = `${CSI}r`;
		for (let r = 1; r <= this.#header; r++) w += `${CSI}${r};1H${CSI}2K`;
		this.#out.write(`${w}${CSI}${this.#out.rows};1H`);
		this.#header = 0;
		this.changed();
	};

	constructor(o: {
		out: TtyOut;
		input: KeyInput | null;
		unicode: boolean;
		color: boolean;
		/** Ctrl-C while a question is open (the terminal is already put back). */
		onInterrupt?: () => void;
		/** Ctrl-Z while a question is open (the terminal is already put back). */
		onSuspend?: () => void;
	}) {
		super();
		this.#out = o.out;
		this.#input = o.input;
		this.#unicode = o.unicode;
		this.#color = o.color;
		this.#onInterrupt = o.onInterrupt ?? (() => process.exit(130));
		this.#onSuspend =
			o.onSuspend ?? (() => process.kill(process.pid, "SIGSTOP"));
	}

	protected changed(): void {
		if (this.#closed || this.#suspended) return;
		if (!this.#active) this.#begin();
		this.#draw();
	}

	#begin(): void {
		this.#active = true;
		const rows = this.#out.rows;
		// What was on the screen goes up into the scrollback, not away.
		this.#out.write(
			`${CSI}?25l${CSI}${rows};1H${"\n".repeat(rows - 1)}${CSI}H`,
		);
		this.#out.on?.("resize", this.#onResize);
		this.#line(
			"For screen readers or plain lines: run again with --plain",
			"dim",
		);
	}

	/** Leaves the dashboard for plain lines: too small, or a question too big. */
	#toPlain(): void {
		if (!this.#plain) {
			this.#plain = true;
			this.#out.write(`${CSI}r${CSI}${this.#out.rows};1H${CSI}?25h\r\n`);
			this.#header = 0;
		}
		if (this.s.prompt && !this.#printed) {
			this.#printed = true;
			for (const l of plainQuestion(this.s.prompt))
				this.#out.write(`${safeText(l)}\r\n`);
			this.#out.write(`Your answer: ${safeText(this.s.input)}`);
		}
	}

	#draw(): void {
		const { columns, rows } = this.#out;
		const lines =
			columns < MIN_COLUMNS || rows < MIN_ROWS
				? null
				: renderDashboard(this.s, columns, rows, { unicode: this.#unicode });
		if (lines === null) {
			this.#toPlain();
			return;
		}
		if (this.#plain) {
			// Room again: back to the dashboard, below what was printed.
			if (this.#printed) this.#out.write("\r\n");
			this.#plain = false;
			this.#printed = false;
			this.#out.write(`${CSI}?25l`);
			this.#header = 0;
		}
		const header = lines.length + 1;
		let w = "";
		if (header !== this.#header) {
			w += `${CSI}${header + 1};${rows}r`;
			// Rows that were dashboard and are now activity are cleared.
			for (let r = header + 1; r <= this.#header; r++)
				w += `${CSI}${r};1H${CSI}2K`;
			w += `${CSI}${rows};1H`;
			this.#header = header;
		}
		w += "\u001b7";
		lines.forEach((l, i) => {
			w += `${CSI}${i + 1};1H${CSI}2K${paint(l, this.#color)}`;
		});
		const rule = (this.#unicode ? "─" : "-").repeat(Math.max(1, columns - 1));
		w += `${CSI}${header};1H${CSI}2K${paint([["dim", rule]], this.#color)}`;
		w += "\u001b8";
		this.#out.write(w);
		// An explanation the box had to cut is listed below.
		if (
			this.s.prompt &&
			!this.#listed &&
			lines.some((l) => l.some(([, t]) => t.includes(CUT_NOTE)))
		) {
			this.#listed = true;
			for (const l of this.s.prompt.lines) this.#line(`  ${l}`, "plain");
		}
	}

	#line(text: string, style: Style): void {
		if (this.#closed || this.#suspended) {
			this.#out.write(`${safeText(text)}\n`);
			return;
		}
		if (!this.#active) this.#begin();
		if (this.#plain) {
			if (this.#printed) this.#out.write("\r\n");
			this.#out.write(`${safeText(text)}\r\n`);
			if (this.#printed && this.s.prompt)
				this.#out.write(`Your answer: ${safeText(this.s.input)}`);
			return;
		}
		if (this.#header === 0) this.#draw();
		for (const l of logLines(text, this.#out.columns))
			this.#out.write(`\r${paint([[style, l]], this.#color)}\r\n`);
	}

	/**
	 * Puts the terminal back before the process stops (Ctrl-Z,
	 * SIGTSTP); `resume` draws again after SIGCONT.
	 */
	suspend(): void {
		if (this.#closed || this.#suspended) return;
		this.#suspended = true;
		if (this.#raw) this.#input?.setRaw(false);
		if (this.#active)
			this.#out.write(`${CSI}r${CSI}${this.#out.rows};1H${CSI}?25h\r\n`);
	}

	resume(): void {
		if (this.#closed || !this.#suspended) return;
		this.#suspended = false;
		if (this.#raw) this.#input?.setRaw(true);
		this.#header = 0;
		this.#printed = false;
		if (this.#active && !this.#plain) this.#out.write(`${CSI}?25l`);
		this.changed();
	}

	plan(
		title: string,
		tasks: Array<{
			id: string;
			label: string;
			state?: TaskState;
			note?: string;
		}>,
	): void {
		this.s.title = safeText(title);
		this.s.tasks = tasks.map((t) => ({
			id: t.id,
			label: safeText(t.label),
			state: t.state ?? "todo",
			...(t.note ? { note: safeText(t.note) } : {}),
		}));
		this.changed();
	}

	add(task: { id: string; label: string }): void {
		if (this.task(task.id)) return;
		this.s.tasks.push({
			id: task.id,
			label: safeText(task.label),
			state: "todo",
		});
		this.changed();
	}

	start(id: string, now?: string): void {
		const t = this.set(id, "now");
		if (!t && now === undefined) return;
		this.s.now = safeText(now ?? t?.label ?? "");
		this.s.count = null;
		this.changed();
	}

	#finish(id: string, state: TaskState, note?: string): void {
		const t = this.set(id, state, note);
		if (t && this.s.tasks.every((x) => x.state !== "now")) {
			this.s.now = null;
			this.s.count = null;
		}
		this.changed();
	}

	done(id: string, note?: string): void {
		this.#finish(id, "done", note);
	}

	fail(id: string, note?: string): void {
		this.#finish(id, "failed", note);
	}

	skip(id: string, note?: string): void {
		this.#finish(id, "skipped", note);
	}

	wait(id: string, now?: string): void {
		const t = this.set(id, "waiting");
		this.s.now = safeText(now ?? t?.label ?? "");
		this.changed();
	}

	now(text: string | null): void {
		this.s.now = text === null ? null : safeText(text);
		this.changed();
	}

	next(text: string | null): void {
		this.s.next = text === null ? null : safeText(text);
		this.changed();
	}

	count(done: number, total: number | null, unit: string): void {
		this.s.count = { done, total, unit };
		this.changed();
	}

	log(line: string): void {
		this.#line(line, "dim");
	}

	say(line: string): void {
		this.#line(line, "plain");
	}

	#question<T>(
		prompt: Prompt,
		answer: (typed: string) => { value: T } | { hint: string },
		interrupted: T,
	): Promise<T> {
		const input = this.#input;
		return new Promise<T>((resolve) => {
			if (!input) {
				resolve(interrupted);
				return;
			}
			this.s.prompt = prompt;
			this.s.input = "";
			this.s.hint = null;
			this.s.scroll = 0;
			this.#printed = false;
			this.#listed = false;
			this.changed();
			let finished = false;
			const finish = (v: T) => {
				if (finished) return;
				finished = true;
				// Raw mode off first: from /dev/tty the stream is gone once stopped.
				input.setRaw(false);
				input.stop();
				this.#raw = false;
				if (this.#plain && this.#printed) this.#out.write("\r\n");
				this.s.prompt = null;
				this.s.input = "";
				this.s.hint = null;
				this.s.scroll = 0;
				this.#printed = false;
				if (!this.#closed) this.changed();
				resolve(v);
			};
			const options = prompt.kind === "choose" ? prompt.options.length : 0;
			const page = Math.max(1, this.#out.rows - 12);
			// The keys' stream first, then raw mode on it (from
			// /dev/tty the stream exists only once started).
			input.start((chunk) => {
				if (finished) return;
				if (chunk.startsWith("\u001b")) {
					// Arrow and page keys move the list of options; others are ignored.
					const step =
						chunk === "\u001b[A"
							? -1
							: chunk === "\u001b[B"
								? 1
								: chunk === "\u001b[5~"
									? -page
									: chunk === "\u001b[6~"
										? page
										: 0;
					if (step !== 0 && options > 0) {
						this.s.scroll = Math.max(
							0,
							Math.min(options - 1, (this.s.scroll ?? 0) + step),
						);
						this.changed();
					}
					return;
				}
				for (const ch of chunk) {
					if (ch === "\u0003" || ch === "\u0004") {
						finish(interrupted);
						this.close([
							"Stopped. Nothing more was changed.",
							"If the window looks wrong, type reset and press Enter.",
						]);
						this.#onInterrupt();
						return;
					}
					if (ch === "\u001a") {
						this.suspend();
						this.#onSuspend();
						return;
					}
					if (ch === "\r" || ch === "\n") {
						const r = answer(this.s.input.trim());
						if ("value" in r) {
							finish(r.value);
							return;
						}
						this.s.hint = r.hint;
						this.s.input = "";
						if (this.#plain) this.#out.write(`\r\n${r.hint}\r\nYour answer: `);
					} else if (ch === "\u007f" || ch === "\b") {
						if (this.s.input !== "" && this.#plain) this.#out.write("\b \b");
						this.s.input = [...this.s.input].slice(0, -1).join("");
					} else if (ch >= " " && [...this.s.input].length < 40) {
						this.s.input += ch;
						if (this.#plain) this.#out.write(safeText(ch));
					}
				}
				if (!this.#plain) this.changed();
			});
			input.setRaw(true);
			this.#raw = true;
		});
	}

	async ask(q: Question): Promise<boolean | null> {
		if (!this.#input) return null;
		const v = await this.#question<boolean>(
			{
				kind: "yesno",
				question: safeText(q.question),
				default: q.default,
				lines: (q.lines ?? []).map(safeText),
				...(q.title ? { title: safeText(q.title) } : {}),
			},
			(typed) =>
				typed === ""
					? { value: q.default }
					: /^y(es)?$/i.test(typed)
						? { value: true }
						: /^no?$/i.test(typed)
							? { value: false }
							: { hint: "Type y or n, then press Enter." },
			false,
		);
		this.#line(`  Answered ${v ? "yes" : "no"}: ${q.question}`, "plain");
		return v;
	}

	async choose(c: Choice): Promise<number | null> {
		if (!this.#input) return null;
		const n = c.options.length;
		const v = await this.#question<number | null>(
			{
				kind: "choose",
				question: safeText(c.question),
				options: c.options.map(safeText),
				none: safeText(c.none),
				lines: (c.lines ?? []).map(safeText),
				...(c.title ? { title: safeText(c.title) } : {}),
			},
			(typed) => {
				if (typed === "" || /^n(o|one)?$/i.test(typed)) return { value: null };
				const k = /^\d{1,3}$/.test(typed) ? Number(typed) : 0;
				return k >= 1 && k <= n
					? { value: k - 1 }
					: {
							hint: `Type a number from 1 to ${n}, or press Enter for ${c.none}.`,
						};
			},
			null,
		);
		this.#line(
			`  Answered: ${v === null ? c.none : (c.options[v] ?? "")}`,
			"plain",
		);
		return v;
	}

	close(final: string[] = []): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#out.off?.("resize", this.#onResize);
		try {
			this.#input?.setRaw(false);
			this.#input?.stop();
		} catch {
			// The terminal may already be gone.
		}
		if (this.#active && !this.#plain && !this.#suspended) {
			this.s.prompt = null;
			const lines = renderDashboard(this.s, this.#out.columns, this.#out.rows, {
				unicode: this.#unicode,
			});
			if (lines) this.#draw();
			this.#out.write(`${CSI}r${CSI}${this.#out.rows};1H${CSI}?25h\r\n`);
		} else if (this.#active) this.#out.write(`${CSI}r${CSI}?25h\r\n`);
		for (const l of final) this.#out.write(`${safeText(l)}\r\n`);
	}
}

// ---------------------------------------------------------------------------
// Plain, sequential lines
// ---------------------------------------------------------------------------

export class PlainUi extends Steps implements Ui {
	readonly mode = "plain" as const;
	readonly #err: (line: string) => void;
	readonly #confirm:
		| ((question: string, o?: { default?: boolean }) => Promise<boolean>)
		| undefined;
	readonly #readLine: ((prompt: string) => Promise<string | null>) | undefined;
	#lastNext: string | null = null;
	#closed = false;
	get interactive(): boolean {
		return this.#confirm !== undefined || this.#readLine !== undefined;
	}

	constructor(o: {
		err: (line: string) => void;
		/** A yes or no from the person; absent when nobody can answer. */
		confirm?: (question: string, o?: { default?: boolean }) => Promise<boolean>;
		/** A line typed by the person; absent when nobody can answer. */
		readLine?: (prompt: string) => Promise<string | null>;
	}) {
		super();
		this.#err = o.err;
		this.#confirm = o.confirm;
		this.#readLine = o.readLine;
	}

	protected changed(): void {}

	#say(line: string): void {
		this.#err(safeText(line));
	}

	#index(id: string): number {
		return this.s.tasks.findIndex((t) => t.id === id) + 1;
	}

	plan(
		title: string,
		tasks: Array<{
			id: string;
			label: string;
			state?: TaskState;
			note?: string;
		}>,
	): void {
		this.s.title = title;
		this.s.tasks = tasks.map((t) => ({
			id: t.id,
			label: t.label,
			state: t.state ?? "todo",
			...(t.note ? { note: t.note } : {}),
		}));
		this.#say(`Musterward · ${title}`);
		this.#say(
			`This takes ${tasks.length} ${tasks.length === 1 ? "step" : "steps"}:`,
		);
		this.s.tasks.forEach((t, i) => {
			this.#say(`  ${i + 1}. ${t.label}${done(t) ? " (done)" : ""}`);
		});
	}

	add(task: { id: string; label: string }): void {
		if (this.task(task.id)) return;
		this.s.tasks.push({ id: task.id, label: task.label, state: "todo" });
	}

	start(id: string): void {
		const t = this.set(id, "now");
		if (t)
			this.#say(
				`Step ${this.#index(id)} of ${this.s.tasks.length}: ${t.label}`,
			);
	}

	done(id: string, note?: string): void {
		const t = this.set(id, "done");
		if (t) this.#say(`  Done: ${t.label}${note ? ` (${note})` : ""}`);
	}

	fail(id: string, note?: string): void {
		const t = this.set(id, "failed");
		if (t) this.#say(`  Failed: ${t.label}${note ? ` (${note})` : ""}`);
	}

	skip(id: string, note?: string): void {
		const t = this.set(id, "skipped");
		if (t) this.#say(`  Skipped: ${t.label}${note ? ` (${note})` : ""}`);
	}

	wait(id: string, now?: string): void {
		const t = this.set(id, "waiting");
		if (t) this.#say(`Waiting: ${now ?? t.label}`);
	}

	now(): void {}

	next(text: string | null): void {
		if (text !== null && text !== this.#lastNext)
			this.#say(`Next for you: ${text}`);
		this.#lastNext = text;
	}

	count(): void {}

	log(line: string): void {
		this.#say(line);
	}

	say(line: string): void {
		this.#say(line);
	}

	#setApart(title: string | undefined, lines: string[] | undefined): void {
		this.#say("");
		if (title) this.#say(`Your answer is needed: ${title}`);
		for (const l of lines ?? []) this.#say(`  ${l}`);
	}

	async ask(q: Question): Promise<boolean | null> {
		if (!this.#confirm && !this.#readLine) return null;
		this.#setApart(q.title, q.lines);
		const prompt = `${safeText(q.question)} Type y for yes or n for no, then press Enter. Enter alone means ${q.default ? "yes" : "no"}. `;
		if (this.#confirm) return this.#confirm(prompt, { default: q.default });
		for (;;) {
			const typed = await this.#readLine?.(prompt);
			if (typed === null || typed === undefined) return null;
			const t = typed.trim();
			if (t === "") return q.default;
			if (/^y(es)?$/i.test(t)) return true;
			if (/^no?$/i.test(t)) return false;
			this.#say("Type y or n, then press Enter.");
		}
	}

	async choose(c: Choice): Promise<number | null> {
		if (!this.#readLine) return null;
		this.#setApart(c.title, c.lines);
		this.#say(c.question);
		c.options.forEach((o, i) => {
			this.#say(`  ${i + 1}. ${o}`);
		});
		const n = c.options.length;
		for (;;) {
			const typed = await this.#readLine(
				`Type a number from 1 to ${n}, then press Enter. Enter alone means ${safeText(c.none)}. `,
			);
			if (typed === null) return null;
			const t = typed.trim();
			if (t === "" || /^n(o|one)?$/i.test(t)) return null;
			const k = /^\d{1,3}$/.test(t) ? Number(t) : 0;
			if (k >= 1 && k <= n) return k - 1;
			this.#say(`Type a number from 1 to ${n}, or press Enter for ${c.none}.`);
		}
	}

	close(final: string[] = []): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const l of final) this.#say(l);
	}
}

// ---------------------------------------------------------------------------
// The real terminal
// ---------------------------------------------------------------------------

/**
 * Keys from the terminal: standard input when it is one, else /dev/tty (the
 * install script arrives on standard input through `curl | sh`); null when
 * there is no terminal at all.
 */
export function terminalKeys(): KeyInput | null {
	const own = process.stdin.isTTY ? (process.stdin as ReadStream) : null;
	if (!own && !canOpenTty()) return null;
	let stream: ReadStream | null = null;
	let listener: ((s: string) => void) | null = null;
	return {
		start(onData) {
			stream = own ?? new ReadStream(openSync("/dev/tty", "r"));
			stream.setEncoding("utf8");
			listener = onData;
			stream.on("data", onData);
			stream.resume();
		},
		stop() {
			if (!stream) return;
			// Never leave the terminal raw, whatever the caller did first.
			if (stream.isTTY) stream.setRawMode(false);
			if (listener) stream.off("data", listener);
			listener = null;
			if (own) own.pause();
			else stream.destroy();
			stream = null;
		},
		setRaw(on) {
			const s = stream ?? own;
			if (s?.isTTY) s.setRawMode(on);
		},
	};
}

/** A line typed in the terminal (standard input, else /dev/tty); null when none. */
export function terminalLine(
	write: (s: string) => void,
): ((prompt: string) => Promise<string | null>) | undefined {
	const keys = process.stdin.isTTY ? "stdin" : hasTerminal() ? "tty" : null;
	if (!keys) return undefined;
	return async (prompt) => {
		const { createInterface } = await import("node:readline/promises");
		let input: NodeJS.ReadableStream & { destroy?: () => void };
		try {
			input =
				keys === "stdin"
					? process.stdin
					: new ReadStream(openSync("/dev/tty", "r"));
		} catch {
			return null;
		}
		write(prompt);
		const rl = createInterface({ input, terminal: false });
		try {
			const it = rl[Symbol.asyncIterator]();
			const r = await it.next();
			return r.done ? null : String(r.value);
		} finally {
			rl.close();
			if (keys === "tty") input.destroy?.();
			else process.stdin.pause();
		}
	};
}

/**
 * Whether a person's terminal is attached, without opening it: standard
 * output or error is a terminal (as under `curl | sh`, whose standard
 * input is the script) and /dev/tty exists. Coding-tool hooks and the
 * background helper have neither, so they never touch the terminal.
 */
function hasTerminal(): boolean {
	return (
		(process.stdout.isTTY === true || process.stderr.isTTY === true) &&
		existsSync("/dev/tty")
	);
}

function canOpenTty(): boolean {
	try {
		new ReadStream(openSync("/dev/tty", "r")).destroy();
		return true;
	} catch {
		return false;
	}
}

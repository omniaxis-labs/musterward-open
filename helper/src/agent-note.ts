import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { backup } from "./files.ts";
import {
	type HookDeps,
	isAway,
	readManifest,
	settingsFolders,
	type Tool,
	writeManifest,
} from "./hooks.ts";
import { inFolder, instructionsFile, toolName } from "./tools.ts";

/**
 * The agent note: a few lines in the coding tool's own instructions file
 * that tell the agent to send its progress at milestones with
 * `mw-push send --stage --status --note`, and to ask the owner with
 * `mw-push ask` when it needs a decision. The hooks only say that a session
 * started, worked or ended; the note is what gives the board a stage and a
 * sentence in the agent's words.
 *
 *   Claude Code  ~/.claude/CLAUDE.md
 *   Codex        ~/.codex/AGENTS.md
 *   Antigravity  ~/.gemini/GEMINI.md
 *   Grok Build   has no such file, so it is not offered the note
 *
 * and the same file in each other settings folder the hooks went into.
 *
 * `mw-push hooks install` offers it only in a terminal and adds it only
 * with a yes to that question (--yes, which agrees to the hooks, does not
 * count). The file is copied to ~/.musterward/backups first. The note sits
 * between two marker lines, so `mw-push hooks remove` takes out exactly
 * those lines and leaves the rest of the file as it was; what was added is
 * kept in ~/.musterward/hooks.json.
 */

export const NOTE_START =
	"<!-- Musterward: added by mw-push hooks install; mw-push hooks remove takes it out -->";
export const NOTE_END = "<!-- Musterward: end -->";

/** The line on the owner's questions. */
export const QUESTIONS_NOTE =
	"When you need the owner's decision, run `mw-push ask` (or use your question tool in Claude Code) with the background, what happens if we leave it, what fixing it gains, and exactly three options, one marked recommended; Musterward adds Other for the owner's own words and Ask for more context. If it exits 3, carry on with work that does not depend on the answer, or end your turn; the answer will be given to you. If it exits 5, the owner wants more context: reply with `mw-push ask --reply <id> --context \"<what they need to know>\"`.";

/** What a progress report carries, said the same way wherever it is asked for. */
export const REPORT_OPTIONS =
	'--stage <planning|design|development|testing|delivered> --status <on_track|waiting_owner|blocked|done> --note "<one short sentence>"';

export const NOTE_LINES = [
	"## Musterward progress",
	"",
	"At each milestone on a branch (a plan agreed, a first working version, tests passing, ready for review, blocked, or waiting for the owner), tell Musterward in one line, from the repository's folder:",
	"",
	`\`mw-push send ${REPORT_OPTIONS}\``,
	"",
	"Send it once per milestone, not after every step: the hooks already say when a session starts, works and ends. Never put secrets, keys, personal data or file paths in the note.",
	"",
	QUESTIONS_NOTE,
] as const;

export const NOTE_BLOCK = [NOTE_START, ...NOTE_LINES, NOTE_END].join("\n");

export function notePath(home: string, tool: Tool): string | null {
	return instructionsFile(home, tool);
}

/** The tool's instructions file in each of its settings folders. */
export function notePaths(home: string, tool: Tool): string[] {
	const usual = instructionsFile(home, tool);
	if (usual === null) return [];
	return [
		usual,
		...settingsFolders(home, tool)
			.slice(1)
			.filter((f) => !isAway(home, tool, f))
			.map((f) => inFolder(f, usual)),
	];
}

const tilde = (home: string, p: string) =>
	p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;

const sha = (s: string) =>
	createHash("sha256").update(s).digest("hex").slice(0, 12);

function read(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

const without = (home: string, tool: Tool): string[] =>
	notePaths(home, tool).filter((p) => !read(p).includes(NOTE_START));

/** Whether every instructions file of the tool already holds the note. */
export function hasNote(home: string, tool: Tool): boolean {
	return notePaths(home, tool).length > 0 && without(home, tool).length === 0;
}

/** What adding the note would change; nothing when it is there already. */
export function planNote(
	home: string,
	tool: Tool,
): Array<{ file: string; text: string }> {
	return without(home, tool).map((path) => ({
		file: tilde(home, path),
		text: "add a short note telling the agent to send its progress at milestones with mw-push send",
	}));
}

/** Adds the note at the end of each file; false when it was already there. */
export function addNote(d: HookDeps, tool: Tool): boolean {
	const paths = without(d.home, tool);
	for (const path of paths) addNoteTo(d, tool, path);
	return paths.length > 0;
}

function addNoteTo(d: HookDeps, tool: Tool, path: string): void {
	const before = read(path);
	// Two folders may share one file, so it can have the note by now.
	if (before.includes(NOTE_START)) return;
	const created = !existsSync(path);
	backup(d, path);
	mkdirSync(dirname(path), { recursive: true });
	const sep = before === "" ? "" : before.endsWith("\n") ? "\n" : "\n\n";
	const after = `${before}${sep}${NOTE_BLOCK}\n`;
	writeFileSync(path, after);
	const m = readManifest(d.home);
	if (path === instructionsFile(d.home, tool))
		m.notes = { ...(m.notes ?? {}), [tool]: { path, created } };
	else m.folder_notes = [...(m.folder_notes ?? []), { tool, path, created }];
	writeManifest(d.home, m);
	d.activity.record(
		"file",
		`Added the Musterward note to ${toolName(tool)}'s instructions`,
		{
			file: tilde(d.home, path),
			change: `added ${NOTE_LINES.length + 2} lines between Musterward's markers`,
			before_sha: before ? sha(before) : null,
			after_sha: sha(after),
		},
	);
}

/** What `remove` would take out of the instructions file, if anything. */
export function planNoteRemove(
	home: string,
	tool: Tool,
): Array<{ file: string; text: string }> {
	return recorded(home, tool)
		.filter((n) => read(n.path).includes(NOTE_START))
		.map((n) => ({
			file: tilde(home, n.path),
			text: "take out the Musterward note (the lines between its markers)",
		}));
}

/** Every note the helper put in for a tool, from the manifest. */
function recorded(
	home: string,
	tool: Tool,
): Array<{ path: string; created: boolean }> {
	const m = readManifest(home);
	const usual = m.notes?.[tool];
	return [
		...(usual ? [usual] : []),
		...(m.folder_notes ?? []).filter((n) => n.tool === tool),
	];
}

/** Takes out exactly the lines between the markers; false when none. */
export function removeNote(d: HookDeps, tool: Tool): boolean {
	let changed = false;
	for (const n of recorded(d.home, tool))
		if (removeNoteFrom(d, tool, n)) changed = true;
	return changed;
}

function removeNoteFrom(
	d: HookDeps,
	tool: Tool,
	n: { path: string; created: boolean },
): boolean {
	// Its folder is not there now: the note stays recorded until it is back.
	if (isAway(d.home, tool, dirname(n.path))) return false;
	const text = read(n.path);
	const lines = text.split("\n");
	// Line endings an editor may have changed to CRLF still match.
	const bare = lines.map((l) => l.replace(/\r$/, ""));
	const start = bare.indexOf(NOTE_START);
	const end = start === -1 ? -1 : bare.indexOf(NOTE_END, start);
	let changed = false;
	if (start !== -1 && end !== -1) {
		backup(d, n.path);
		// The blank line put before the note goes with it.
		const from = start > 0 && bare[start - 1] === "" ? start - 1 : start;
		lines.splice(from, end - from + 1);
		const after = lines.join("\n");
		if (n.created && after.trim() === "") rmSync(n.path);
		else writeFileSync(n.path, after);
		d.activity.record(
			"file",
			`Took the Musterward note out of ${toolName(tool)}'s instructions`,
			{ file: tilde(d.home, n.path), change: "took out the note" },
		);
		changed = true;
	}
	// Markers that cannot be found (edited by hand) are not forgotten: the
	// note stays recorded, so a later remove can try again.
	if (!changed && text.includes(NOTE_START)) return false;
	const m = readManifest(d.home);
	if (m.notes?.[tool]?.path === n.path) delete m.notes[tool];
	m.folder_notes = (m.folder_notes ?? []).filter((f) => f.path !== n.path);
	if (m.folder_notes.length === 0) delete m.folder_notes;
	writeManifest(d.home, m);
	return changed;
}

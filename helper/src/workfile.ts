import {
	closeSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Activity } from "./activity.ts";
import { tilde } from "./facts.ts";
import { type ProcessRunner, runProcess } from "./proc.ts";
import type { Ui } from "./ui.ts";

/**
 * Finding the work file to bring in and keep in sync: the
 * person is told in plain words what a work file is, the helper offers the
 * ones it finds (only after a yes to looking, and only in the folders
 * named), or the macOS file picker, and remembers the one chosen.
 *
 * Looking reads folder names, and the first bytes of JSON files whose name
 * says board, programme, progress or state, to see whether they have the
 * shape of a work file. Nothing is sent while looking.
 */

export const WORK_FILE_WORDS =
	"A work file is the JSON file your coding agents keep their progress in: a list of items, each with an id, a title, its stage and status, and a history of updates (often called board.json or state.json, in a project folder). Musterward is sent only those fields; nothing else in it leaves this computer.";

const NAME = /(board|programme|program|progress|state)[^/]*\.json$/i;
const SKIP = new Set([
	"node_modules",
	".git",
	"Library",
	".Trash",
	"dist",
	"build",
	".next",
	"coverage",
	".cache",
]);
const MAX_DEPTH = 4;
const MAX_VISITS = 5_000;
const MAX_FOUND = 20;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/** Whether a file has the shape of a work file: `{ items: [{ id, ... }] }`. */
export function looksLikeWorkFile(path: string): boolean {
	try {
		const s = statSync(path);
		if (!s.isFile() || s.size > MAX_FILE_BYTES || s.size < 10) return false;
		// A cheap look first: a work file names its items near the start.
		const fd = openSync(path, "r");
		const head = Buffer.alloc(Math.min(4096, s.size));
		try {
			readSync(fd, head, 0, head.length, 0);
		} finally {
			closeSync(fd);
		}
		if (!head.toString("utf8").includes('"items"')) return false;
		const j = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (typeof j !== "object" || j === null || Array.isArray(j)) return false;
		const items = (j as { items?: unknown }).items;
		return (
			Array.isArray(items) &&
			items.some(
				(i) =>
					typeof i === "object" &&
					i !== null &&
					typeof (i as { id?: unknown }).id === "string",
			)
		);
	} catch {
		return false;
	}
}

/** Work files under the folders, nearest first, at most 20. */
export function findWorkFiles(roots: string[]): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	let visits = 0;
	const walk = (dir: string, depth: number) => {
		if (found.length >= MAX_FOUND || visits >= MAX_VISITS) return;
		visits++;
		let names: string[];
		try {
			names = readdirSync(dir).sort();
		} catch {
			return;
		}
		const folders: string[] = [];
		for (const n of names) {
			if (SKIP.has(n)) continue;
			const p = join(dir, n);
			let st: ReturnType<typeof lstatSync>;
			try {
				// lstat: a symbolic link is never followed, so nothing outside the
				// folders named is opened.
				st = lstatSync(p);
			} catch {
				continue;
			}
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				// Hidden folders are skipped, except the one an agent keeps notes in.
				if (!n.startsWith(".") || n === ".claude") folders.push(p);
			} else if (NAME.test(n) && !seen.has(p) && looksLikeWorkFile(p)) {
				seen.add(p);
				found.push(p);
				if (found.length >= MAX_FOUND) return;
			}
		}
		if (depth === 0) return;
		for (const f of folders) walk(f, depth - 1);
	};
	for (const r of roots) walk(resolve(r), MAX_DEPTH);
	return found;
}

/** How a chosen file is described to Musterward: its name and folder only. */
export function workFileWords(path: string): { name: string; folder: string } {
	return { name: basename(path), folder: basename(dirname(path)) };
}

export type PickDeps = {
	home: string;
	platform: NodeJS.Platform;
	activity: Activity;
	ui: Ui;
	err: (line: string) => void;
	run?: ProcessRunner;
};

/** Text for an AppleScript string. */
const appleText = (s: string) =>
	s.slice(0, 900).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

const OTHER = "Choose another file…";

/** The macOS file picker, for JSON files; null when cancelled. */
async function filePicker(d: PickDeps): Promise<string | null> {
	const r = await (d.run ?? runProcess)(
		"osascript",
		[
			"-e",
			`POSIX path of (choose file with prompt "${appleText("Choose your work file: the JSON file your agents keep their progress in")}" of type {"public.json"})`,
		],
		{ timeoutMs: 600_000 },
	);
	d.activity.record("command", "Showed the macOS file picker", {
		command: "osascript -e 'choose file …'",
		exit: r.code,
	});
	const p = r.stdout.trim();
	return r.code === 0 && p.startsWith("/") ? p : null;
}

/** A pick from a list in a macOS window (nobody at a terminal). */
async function listPicker(
	d: PickDeps,
	files: string[],
): Promise<string | "other" | null> {
	const items = [...files.map((f) => tilde(d.home, f)), OTHER];
	const r = await (d.run ?? runProcess)(
		"osascript",
		[
			"-e",
			`choose from list {${items.map((i) => `"${appleText(i)}"`).join(", ")}} with title "Musterward" with prompt "${appleText(`Which work file should Musterward bring in and keep in sync? ${WORK_FILE_WORDS}`)}" OK button name "Use this file" cancel button name "Not now"`,
		],
		{ timeoutMs: 600_000 },
	);
	d.activity.record("command", "Asked which work file to use", {
		command: "osascript -e 'choose from list …'",
		exit: r.code,
	});
	const picked = r.stdout.trim();
	if (r.code !== 0 || picked === "" || picked === "false") return null;
	if (picked === OTHER) return "other";
	const i = items.indexOf(picked);
	return i >= 0 && i < files.length ? (files[i] as string) : null;
}

/**
 * The work file to use: looked for in `roots` (the caller has asked before
 * looking), offered as a list, else the macOS file picker. In a terminal
 * the list is a numbered question; with nobody there, a macOS window.
 * Null when nothing was chosen.
 */
export async function pickWorkFile(
	d: PickDeps,
	roots: string[],
	o: { terminal: boolean },
): Promise<string | null> {
	const files = roots.length > 0 ? findWorkFiles(roots) : [];
	d.activity.record(
		"file",
		files.length > 0
			? `Found ${files.length} possible work ${files.length === 1 ? "file" : "files"}`
			: "Found no work files",
		{
			file: roots.map((r) => tilde(d.home, r)).join(", ") || "(no folders)",
			change:
				"looked for JSON files named like a board and checked their shape (nothing sent)",
			found: files.map((f) => tilde(d.home, f)),
		},
	);
	const mac = d.platform === "darwin";
	if (o.terminal) {
		if (files.length === 0 && !mac) return null;
		const options = [
			...files.map((f) => tilde(d.home, f)),
			...(mac ? [OTHER] : []),
		];
		const i = await d.ui.choose({
			title: "Choose your work file",
			lines: [WORK_FILE_WORDS],
			question:
				files.length > 0
					? "Which work file should Musterward bring in and keep in sync?"
					: roots.length > 0
						? "No work file was found there. Choose one yourself?"
						: "Choose your work file yourself?",
			options,
			none: "none of these",
		});
		if (i === null) return null;
		if (i < files.length) return files[i] as string;
		return filePicker(d);
	}
	// With nobody at a terminal and no macOS window to ask in, nothing is chosen.
	if (!mac) return null;
	const pick = files.length > 0 ? await listPicker(d, files) : "other";
	if (pick === "other") return filePicker(d);
	return pick;
}

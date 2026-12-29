import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Activity } from "./activity.ts";
import { backup, musterwardDir, privateDir, writeFileAtomic } from "./files.ts";
import { helperArgv, helperCommand } from "./launcher.ts";
import { claudeQuestionPlan, codexQuestionPlan } from "./question-hooks.ts";
import {
	type CodingTool,
	hooksFile,
	inFolder,
	toolName,
	usualFolder,
} from "./tools.ts";

/**
 * mw-push hooks install | remove: the coding-tool hooks that send status
 * updates and ask Musterward whether to run or pause.
 *
 *   Claude Code  ~/.claude/settings.json: "mw-push check" before each prompt
 *                and each tool; "mw-push session start|turn|end" when a
 *                session starts, the agent or a helper agent finishes a
 *                turn, and the session ends (the branch's status);
 *                the spool flushed at session start.
 *   Codex        ~/.codex/hooks.json: "mw-push check" before each prompt and
 *                each tool; ~/.codex/config.toml: notify runs mw-push after
 *                each turn (only when no other notify program is set), which
 *                sends the branch's status.
 *   Both         the hooks for the owner's questions (question-hooks.ts).
 *   Grok Build   ~/.cursor/hooks.json: "mw-push session start|turn|end".
 *   Antigravity  ~/.gemini/config/hooks.json: "mw-push session start|turn".
 *                It has no hook for the end of a session.
 *
 * A person with more than one account in Claude Code or Codex may keep a
 * settings folder for each (CLAUDE_CONFIG_DIR, CODEX_HOME). A tool started
 * with one reads its hooks only from there, so the hooks go into each folder
 * the person names, and are updated and taken out there too.
 *
 * The last two have no check hook: the owner's pause does not reach them.
 *
 * Hooks put in by an earlier helper that differ from today's are listed
 * and replaced by `install` (the old entries out, the new ones in).
 *
 * Every command names the helper by its absolute path (launcher.ts), so a
 * tool started from the Dock, without ~/.local/bin on its PATH, still runs
 * it; `hooks install` then starts the helper once the same way
 * to check it works.
 *
 * Exactly what will change is listed first and nothing is written without a
 * yes (or --yes). Each file is copied to ~/.musterward/backups first. What
 * was added is kept in ~/.musterward/hooks.json, so `remove` takes out only
 * those entries and lines and leaves everything else as it was. Running
 * either twice changes nothing the second time.
 */

export type Tool = CodingTool;

type HookEntry = Record<string, unknown> & { command: string };
type Group = { matcher?: string; hooks: HookEntry[] };
type Plan = { event: string; matcher?: string; hook: HookEntry; why: string };

export function claudePlan(argv: string[]): Plan[] {
	const check: HookEntry = {
		type: "command",
		command: helperCommand(argv, "check"),
		timeout: 10,
	};
	const moment = (m: "start" | "turn" | "end"): HookEntry => ({
		type: "command",
		command: helperCommand(argv, `session ${m} --tool claude-code`),
		async: true,
		// Caps a stuck git or network call; the helper itself
		// gives up after 3 seconds.
		timeout: 15,
	});
	return [
		{
			event: "UserPromptSubmit",
			hook: check,
			why: "ask whether to run or pause before each prompt",
		},
		{
			event: "PreToolUse",
			matcher: "*",
			hook: check,
			why: "ask whether to run or pause before each tool",
		},
		{
			event: "SessionStart",
			hook: moment("start"),
			why: "say a session started on this branch",
		},
		{
			event: "SessionStart",
			hook: {
				type: "command",
				command: helperCommand(argv, "spool --flush"),
				async: true,
				timeout: 30,
			},
			why: "send any updates kept while offline",
		},
		{
			event: "Stop",
			hook: moment("turn"),
			why: "say the agent is working on this branch (at most every 10 minutes)",
		},
		{
			event: "SubagentStop",
			hook: moment("turn"),
			why: "say a helper agent is working on this branch (at most every 10 minutes)",
		},
		{
			event: "SessionEnd",
			hook: moment("end"),
			why: "say the session ended (its status stays as it is)",
		},
		// The owner's questions: question-hooks.ts.
		...claudeQuestionPlan(argv),
	];
}

/** The entries a tool's hooks should have now, as comparable keys. */
function planKeys(tool: Tool, argv: string[]): Set<string> {
	return new Set(
		planOf(tool, argv).map(
			(p) =>
				`${p.event}\n${p.matcher ?? ""}\n${p.hook.command}\n${p.hook.timeout ?? ""}`,
		),
	);
}

/** Whether one file's recorded hooks differ from today's. */
function fileOutdated(tool: Tool, argv: string[], f: InstalledFile): boolean {
	if (!f.json) return false;
	const want = planKeys(tool, argv);
	const have = new Set(
		f.json.map(
			(a) => `${a.event}\n${a.matcher ?? ""}\n${a.command}\n${a.timeout ?? ""}`,
		),
	);
	return want.size !== have.size || [...want].some((w) => !have.has(w));
}

/** Whether a file still holds the notify line recorded for it. */
function holdsLine(f: InstalledFile): boolean {
	try {
		const has = readFileSync(f.path, "utf8").split("\n");
		return !!f.lines?.some((l) => !l.startsWith("#") && has.includes(l));
	} catch {
		return false;
	}
}

/**
 * Whether the hooks an earlier helper put in differ from today's (a new
 * command, or the helper moved): `install` then replaces them. A settings
 * folder that is not there now is not counted: nothing can be done to it.
 */
export function hooksOutdated(
	home: string,
	tool: Tool,
	argvIn?: string[],
): boolean {
	const argv = argvOf(home, argvIn);
	return recorded(home, tool).some(
		(f) =>
			!isAway(home, tool, dirname(f.path)) &&
			(fileOutdated(tool, argv, f) ||
				(!!f.lines &&
					!f.lines.includes(codexNotifyLine(argv)) &&
					holdsLine(f))),
	);
}

export function codexPlan(argv: string[]): Plan[] {
	const check: HookEntry = {
		type: "command",
		command: helperCommand(argv, "check"),
		timeout: 10,
	};
	return [
		{
			event: "UserPromptSubmit",
			hook: check,
			why: "ask whether to run or pause before each prompt",
		},
		{
			event: "PreToolUse",
			matcher: ".*",
			hook: check,
			why: "ask whether to run or pause before each tool",
		},
		// The owner's questions: question-hooks.ts.
		...codexQuestionPlan(argv),
	];
}

/** The smallest useful plan: say when a session starts, works and ends. */
function sessionPlan(
	tool: Tool,
	argv: string[],
	moments: Array<
		[event: string, moment: "start" | "turn" | "end", why: string]
	>,
	entry: Record<string, unknown> = {},
): Plan[] {
	return moments.map(([event, moment, why]) => ({
		event,
		hook: {
			...entry,
			command: helperCommand(argv, `session ${moment} --tool ${tool}`),
			timeout: 15,
		},
		why,
	}));
}

const WHY_START = "say a session started on this branch";
const WHY_TURN =
	"say the agent is working on this branch (at most every 10 minutes)";

export function grokPlan(argv: string[]): Plan[] {
	return sessionPlan("grok-build", argv, [
		["sessionStart", "start", WHY_START],
		["stop", "turn", WHY_TURN],
		[
			"subagentStop",
			"turn",
			"say a helper agent is working on this branch (at most every 10 minutes)",
		],
		["sessionEnd", "end", "say the session ended (its status stays as it is)"],
	]);
}

export function antigravityPlan(argv: string[]): Plan[] {
	return sessionPlan(
		"antigravity",
		argv,
		[
			["SessionStart", "start", WHY_START],
			["Stop", "turn", WHY_TURN],
		],
		{ type: "command" },
	);
}

const PLANS: Record<Tool, (argv: string[]) => Plan[]> = {
	"claude-code": claudePlan,
	codex: codexPlan,
	"grok-build": grokPlan,
	antigravity: antigravityPlan,
};
const planOf = (tool: Tool, argv: string[]): Plan[] => PLANS[tool](argv);

/**
 * How each tool's file holds its hooks. Claude Code and Codex group them by
 * matcher under "hooks"; Grok Build lists them directly under "hooks", in a
 * file with a version; Antigravity lists them under a name of our own.
 */
const isFlat = (tool: Tool) => tool === "grok-build" || tool === "antigravity";
const section = (tool: Tool) =>
	tool === "antigravity" ? "musterward" : "hooks";

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** Why a tool's file is left alone, or null when hooks can be added. */
function unreadable(
	json: Record<string, unknown> | null,
	tool: Tool,
	plan: Plan[],
): string | null {
	if (json === null)
		return "is not valid JSON, so it is left alone. Fix it, then run this again.";
	const own = json[section(tool)];
	if (
		own === undefined ||
		(isRecord(own) &&
			plan.every(
				(p) => own[p.event] === undefined || Array.isArray(own[p.event]),
			))
	)
		return null;
	return `has a "${section(tool)}" section in a form the helper does not know, so it is left alone.`;
}

export const CODEX_NOTIFY_COMMENT =
	"# Added by Musterward: sends a status update after each turn (mw-push hooks remove takes it out)";

/** Codex's notify line: the helper's absolute path, then send --codex. */
export function codexNotifyLine(argv: string[]): string {
	return `notify = ${JSON.stringify([...argv, "send", "--codex"])}`;
}

/** A file the hooks went into, and exactly what was put there. */
type InstalledFile = {
	path: string;
	created: boolean;
	json?: Array<{
		event: string;
		matcher?: string;
		command: string;
		timeout?: number;
	}>;
	lines?: string[];
	/** The file had no version, and one was added. */
	version?: true;
};

type Manifest = {
	v: 1;
	tools: Partial<Record<Tool, { files: InstalledFile[] }>>;
	/** The agent note in each tool's instructions file (agent-note.ts). */
	notes?: Partial<Record<Tool, { path: string; created: boolean }>>;
	/** The same note in the other settings folders. */
	folder_notes?: Array<{ tool: Tool; path: string; created: boolean }>;
	/**
	 * Files in a settings folder that was not there when the hooks came out
	 * (moved, or on a drive not mounted): cleaned once it is back.
	 */
	away?: Partial<Record<Tool, InstalledFile[]>>;
	/**
	 * Hooks and lines of ours taken out before: a folder copied while they
	 * were in may still hold them, whenever it is named.
	 */
	retired?: Partial<
		Record<Tool, { json: NonNullable<InstalledFile["json"]>; lines: string[] }>
	>;
	/** Folders the person named whose hooks could not go in yet. */
	folders?: Partial<Record<Tool, string[]>>;
};

export type HookDeps = {
	home: string;
	activity: Activity;
	now: () => number;
	/** How hooks start the helper; by default helperArgv(home). */
	argv?: string[];
	/** More settings folders for this tool; remembered from then on. */
	folders?: readonly string[] | undefined;
	/**
	 * Whether to put back a hook the person took out by hand. Never for a
	 * request from the portal, which may run on a yes given earlier.
	 */
	repair?: boolean;
};

const argvOf = (home: string, argv?: string[]) => argv ?? helperArgv(home);

export type Change = { file: string; text: string };

function manifestPath(home: string): string {
	return join(musterwardDir(home), "hooks.json");
}

export function readManifest(home: string): Manifest {
	try {
		const m = JSON.parse(readFileSync(manifestPath(home), "utf8")) as Manifest;
		if (m?.v === 1 && typeof m.tools === "object") return m;
	} catch {
		// None yet.
	}
	return { v: 1, tools: {} };
}

export function writeManifest(home: string, m: Manifest): void {
	privateDir(home);
	writeFileAtomic(manifestPath(home), `${JSON.stringify(m, null, 2)}\n`);
}

const recorded = (home: string, tool: Tool): InstalledFile[] =>
	readManifest(home).tools[tool]?.files ?? [];

/**
 * The settings folders a tool's hooks go in: its usual one, those the
 * person named before (known by the files recorded there) and those named
 * now.
 */
export function settingsFolders(
	home: string,
	tool: Tool,
	more: readonly string[] = [],
): string[] {
	return [
		...new Set([
			usualFolder(home, tool),
			...recorded(home, tool).map((f) => dirname(f.path)),
			...(readManifest(home).folders?.[tool] ?? []),
			...more.map((f) => resolve(f)),
		]),
	];
}

/**
 * A folder the person named that is not there now: deleted, moved, or on a
 * drive that is not mounted. It is never made again, and what is recorded
 * for it is kept. The usual folder is made when it is missing.
 */
export const isAway = (home: string, tool: Tool, folder: string): boolean =>
	folder !== usualFolder(home, tool) && !existsSync(folder);

/** Keeps what one file holds now; `null` when nothing of ours is left. */
function keepRecord(
	home: string,
	tool: Tool,
	path: string,
	now: InstalledFile | null,
): void {
	const m = readManifest(home);
	const files = (m.tools[tool]?.files ?? []).filter((f) => f.path !== path);
	if (now) files.push(now);
	if (files.length > 0) m.tools[tool] = { files };
	else delete m.tools[tool];
	const away = (m.away?.[tool] ?? []).filter((f) => f.path !== path);
	if (away.length > 0) m.away = { ...m.away, [tool]: away };
	else delete m.away?.[tool];
	writeManifest(home, m);
}

/** Which tools have Musterward's hooks on, from the manifest. */
export function hooksState(home: string): Record<Tool, boolean> {
	const m = readManifest(home);
	return {
		"claude-code": !!m.tools["claude-code"],
		codex: !!m.tools.codex,
		"grok-build": !!m.tools["grok-build"],
		antigravity: !!m.tools.antigravity,
	};
}

const tilde = (home: string, p: string) =>
	p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;

function readJson(path: string): Record<string, unknown> | null {
	if (!existsSync(path)) return {};
	try {
		const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return typeof v === "object" && v !== null && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function listOf<T>(
	hooks: Record<string, unknown> | undefined,
	event: string,
): T[] {
	const g = hooks?.[event];
	return Array.isArray(g) ? (g as T[]) : [];
}

function hasHook(
	hooks: Record<string, unknown> | undefined,
	tool: Tool,
	p: Plan,
): boolean {
	if (isFlat(tool))
		return listOf<HookEntry>(hooks, p.event).some(
			(h) => h?.command === p.hook.command,
		);
	return listOf<Group>(hooks, p.event).some(
		(g) =>
			(g.matcher ?? undefined) === p.matcher &&
			Array.isArray(g.hooks) &&
			g.hooks.some((h) => h?.command === p.hook.command),
	);
}

/** Whether a file still holds one recorded hook. */
const holds = (
	hooks: Record<string, unknown> | undefined,
	tool: Tool,
	e: { event: string; matcher?: string; command: string },
): boolean =>
	hasHook(hooks, tool, {
		event: e.event,
		...(e.matcher !== undefined ? { matcher: e.matcher } : {}),
		hook: { command: e.command },
		why: "",
	});

const sha = (s: string) =>
	createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Files set aside earlier whose folder is back. */
const cameBack = (home: string, tool: Tool): InstalledFile[] =>
	(readManifest(home).away?.[tool] ?? []).filter((f) =>
		existsSync(dirname(f.path)),
	);

/** The tools `remove` has something to do for. */
export function hasSomethingToRemove(home: string, tool: Tool): boolean {
	return hooksState(home)[tool] || cameBack(home, tool).length > 0;
}

/**
 * What one file needs. Codex has two in each folder, and each is on its own:
 * its own step, its own record and its own name in what is said.
 */
type Step = {
	folder: string;
	path: string;
	kind: "hooks" | "notify";
	/**
	 * change: hooks to add or replace; adopt: today's are there but not on
	 * record; repair: on record, and taken out by hand since; leave: not in a
	 * form the helper can read; away: its folder is not there now.
	 */
	need: "nothing" | "change" | "adopt" | "repair" | "leave" | "away";
	/** Older hooks of ours in this file, to take out first. */
	old: InstalledFile | null;
	/** Today's hooks not to add: the person took out the ones they replace. */
	declined?: Plan[];
	lines: Change[];
};

const setsNotify = (text: string) => /^\s*notify\s*=/m.test(text);

/** Every file's step for a tool, read before anything is written. */
function stepsFor(
	home: string,
	tool: Tool,
	argv: string[],
	more: readonly string[] = [],
	repair = true,
): Step[] {
	// What the helper ever put in for this tool: a folder that is a copy of its
	// usual one, or back after being away, may hold older hooks under no record
	// of its own.
	const m = readManifest(home);
	const known: InstalledFile[] = [
		...recorded(home, tool),
		...(m.away?.[tool] ?? []),
		{ path: "", created: false, ...m.retired?.[tool] },
	];
	return settingsFolders(home, tool, more).flatMap((folder) => {
		const steps = [hooksStep(home, tool, argv, folder, known, repair)];
		if (tool === "codex") steps.push(notifyStep(home, argv, folder, known));
		return steps;
	});
}

function hooksStep(
	home: string,
	tool: Tool,
	argv: string[],
	folder: string,
	known: InstalledFile[],
	repair: boolean,
): Step {
	const path = inFolder(folder, hooksFile(home, tool));
	const file = tilde(home, path);
	const step: Step = {
		folder,
		path,
		kind: "hooks",
		need: "nothing",
		old: null,
		lines: [],
	};
	if (isAway(home, tool, folder)) return { ...step, need: "away" };
	const plan = planOf(tool, argv);
	const json = readJson(path);
	const why = unreadable(json, tool, plan);
	if (json === null || why !== null)
		return { ...step, need: "leave", lines: [{ file, text: why ?? "" }] };
	const own = json[section(tool)] as Record<string, unknown> | undefined;
	const add = (p: Plan): Change => ({
		file,
		text: `add "${p.hook.command}" on ${p.event}: ${p.why}`,
	});
	const record = recorded(home, tool).find((f) => f.path === path);
	if (record && fileOutdated(tool, argv, record)) {
		const gone = (record.json ?? []).filter((e) => !holds(own, tool, e));
		const bare = helperCommand(argv, "");
		const declined = repair
			? []
			: plan.filter((p) =>
					gone.some(
						(e) =>
							e.event === p.event &&
							e.matcher === p.matcher &&
							e.command.endsWith(` ${p.hook.command.slice(bare.length)}`),
					),
				);
		return {
			...step,
			need: "change",
			old: record,
			declined,
			lines: [
				...planTakeOut(home, record),
				...plan.filter((p) => !declined.includes(p)).map(add),
			],
		};
	}
	const missing = plan.filter((p) => !hasHook(own, tool, p)).map(add);
	if (record)
		return missing.length > 0
			? { ...step, need: "repair", lines: missing }
			: step;
	const keyOf = (e: {
		event: string;
		matcher?: string | undefined;
		command: string;
	}) => `${e.event}\n${e.matcher ?? ""}\n${e.command}`;
	const seen = new Set(
		plan.map((p) =>
			keyOf({ event: p.event, matcher: p.matcher, command: p.hook.command }),
		),
	);
	const older = known
		.flatMap((f) => f.json ?? [])
		.filter((e) => {
			if (seen.has(keyOf(e))) return false;
			seen.add(keyOf(e));
			return holds(own, tool, e);
		});
	const old: InstalledFile | null =
		older.length > 0
			? {
					path,
					created: known.find((f) => f.path === path)?.created ?? false,
					json: older,
				}
			: null;
	const lines = [...(old ? planTakeOut(home, old) : []), ...missing];
	if (lines.length > 0) return { ...step, need: "change", old, lines };
	// Hooks copied in with the rest of a folder are the helper's all the same.
	return {
		...step,
		need: "adopt",
		lines: [
			{
				file,
				text: "already has Musterward's hooks: keep it on record, so it is updated and cleaned with the rest",
			},
		],
	};
}

function notifyStep(
	home: string,
	argv: string[],
	folder: string,
	known: InstalledFile[],
): Step {
	const path = join(folder, "config.toml");
	const file = tilde(home, path);
	const step: Step = {
		folder,
		path,
		kind: "notify",
		need: "nothing",
		old: null,
		lines: [],
	};
	if (isAway(home, "codex", folder)) return { ...step, need: "away" };
	let text: string;
	try {
		text = existsSync(path) ? readFileSync(path, "utf8") : "";
	} catch {
		return {
			...step,
			need: "leave",
			lines: [{ file, text: "cannot be read, so it is left alone." }],
		};
	}
	const today = codexNotifyLine(argv);
	const has = text.split("\n");
	const record = recorded(home, "codex").find((f) => f.path === path);
	const older = known
		.flatMap((f) => f.lines ?? [])
		.filter((l) => !l.startsWith("#") && l !== today && has.includes(l));
	const old: InstalledFile | null =
		older.length > 0
			? {
					path,
					created: record?.created ?? false,
					lines: [CODEX_NOTIFY_COMMENT, ...new Set(older)],
				}
			: null;
	// The person's own notify program is never replaced.
	const free = !setsNotify(has.filter((l) => !older.includes(l)).join("\n"));
	const lines = [
		...(old ? planTakeOut(home, old) : []),
		...(free
			? [
					{
						file,
						text: `add the line ${today}: send a status update after each turn`,
					},
				]
			: []),
	];
	if (old) return { ...step, need: "change", old, lines };
	if (record) return { ...step, need: free ? "repair" : "nothing", lines };
	if (free) return { ...step, need: "change", lines };
	return has.includes(today)
		? {
				...step,
				need: "adopt",
				lines: [
					{
						file,
						text: "already has Musterward's notify line: keep it on record, so it is updated and cleaned with the rest",
					},
				],
			}
		: step;
}

const wanted = (repair: boolean) => (s: Step) =>
	s.need !== "nothing" && s.need !== "away" && (repair || s.need !== "repair");

/** What `install` would change for a tool, without changing anything. */
export function planInstall(
	home: string,
	tool: Tool,
	argvIn?: string[],
	more: readonly string[] = [],
	repair = true,
): Change[] {
	return stepsFor(home, tool, argvOf(home, argvIn), more, repair)
		.filter(wanted(repair))
		.flatMap((s) => s.lines);
}

/** Adds the hooks; returns what changed (empty when already on). */
export function install(d: HookDeps, tool: Tool): Change[] {
	return installEach(d, tool).changes;
}

/** A file that was left, in words that follow its name and a colon. */
export type Skipped = { file: string; why: string };
export type Outcome = {
	changes: Change[];
	/** Files that could not be read or changed. */
	skipped: Skipped[];
	/** Files whose settings folder is not there now. */
	away: string[];
};

const UNREADABLE = "it is not in a form the helper can read";
class LeftAlone extends Error {}
const reason = (e: unknown): string => {
	if (e instanceof LeftAlone) return UNREADABLE;
	const code = (e as NodeJS.ErrnoException)?.code;
	return `it could not be changed${code ? ` (${code})` : ""}`;
};

/** The settings files, one for each folder, that are not there now. */
export function awayFiles(home: string, tool: Tool): string[] {
	return settingsFolders(home, tool)
		.filter((f) => isAway(home, tool, f))
		.map((f) => tilde(home, inFolder(f, hooksFile(home, tool))));
}

/**
 * Adds the hooks to every settings folder. Each file is on its own: one that
 * cannot be changed is named in `skipped` and stops no other, and each is
 * recorded as soon as it is written.
 */
export function installEach(d: HookDeps, tool: Tool): Outcome {
	const argv = argvOf(d.home, d.argv);
	const steps = stepsFor(d.home, tool, argv, d.folders, d.repair ?? true);
	const out: Outcome = { changes: [], skipped: [], away: [] };
	// Named folders are remembered before anything is tried, so the same
	// command, without the folder, finishes the job once a file is mended.
	const named = (d.folders ?? []).map((f) => resolve(f));
	if (named.length > 0) {
		const m = readManifest(d.home);
		m.folders = {
			...m.folders,
			[tool]: [...new Set([...(m.folders?.[tool] ?? []), ...named])],
		};
		writeManifest(d.home, m);
	}
	for (const s of steps.filter(wanted(d.repair ?? true))) {
		try {
			if (s.need === "leave") throw new LeftAlone();
			const created =
				[
					...recorded(d.home, tool),
					...(readManifest(d.home).away?.[tool] ?? []),
				].find((f) => f.path === s.path)?.created ?? !existsSync(s.path);
			if (s.old && !takeOut(d, tool, s.old)) throw new LeftAlone();
			if (s.kind === "hooks") writeHooks(d, tool, s, argv, created);
			else writeNotify(d, s.path, argv, created);
			out.changes.push(...s.lines);
		} catch (e) {
			out.skipped.push({ file: tilde(d.home, s.path), why: reason(e) });
		}
	}
	out.away = awayFiles(d.home, tool);
	return out;
}

/** Adds the hooks to one file and records them. */
function writeHooks(
	d: HookDeps,
	tool: Tool,
	{ path: file, declined = [] }: Step,
	argv: string[],
	created: boolean,
): void {
	const plan = planOf(tool, argv);
	const json = readJson(file);
	if (json === null || unreadable(json, tool, plan) !== null)
		throw new LeftAlone();
	const earlier = recorded(d.home, tool).find((f) => f.path === file);
	const own = json[section(tool)];
	const hooks = (isRecord(own) ? own : {}) as Record<string, unknown[]>;
	const ours: NonNullable<InstalledFile["json"]> = [];
	let added = 0;
	for (const p of plan) {
		const matcher = p.matcher !== undefined ? { matcher: p.matcher } : {};
		ours.push({
			event: p.event,
			...matcher,
			command: p.hook.command,
			// Kept so hooks without today's time limit count as outdated.
			...(typeof p.hook.timeout === "number"
				? { timeout: p.hook.timeout }
				: {}),
		});
		// One the person took out stays out, and on record as theirs to put back.
		const left = declined.some(
			(o) => o.event === p.event && o.hook.command === p.hook.command,
		);
		if (left || hasHook(hooks, tool, p)) continue;
		added++;
		hooks[p.event] = [
			...listOf<unknown>(hooks, p.event),
			isFlat(tool) ? p.hook : { ...matcher, hooks: [p.hook] },
		];
	}
	json[section(tool)] = hooks;
	// Grok Build reads no file without a version.
	const version = tool === "grok-build" && json.version === undefined;
	if (version) json.version = 1;
	if (added > 0 || version) {
		backup(d, file);
		mkdirSync(dirname(file), { recursive: true });
		const before = existsSync(file) ? readFileSync(file, "utf8") : "";
		const after = `${JSON.stringify(json, null, 2)}\n`;
		writeFileSync(file, after);
		d.activity.record("file", `Added Musterward's hooks to ${toolName(tool)}`, {
			file: tilde(d.home, file),
			change: `added ${added} hook entries: ${ours.map((a) => `${a.event} "${a.command}"`).join("; ")}`,
			before_sha: before ? sha(before) : null,
			after_sha: sha(after),
		});
	}
	keepRecord(d.home, tool, file, {
		path: file,
		created,
		json: ours,
		...(version || earlier?.version ? { version: true } : {}),
	});
}

/** Adds Codex's notify line to one file and records it. */
function writeNotify(
	d: HookDeps,
	path: string,
	argv: string[],
	created: boolean,
): void {
	const line = codexNotifyLine(argv);
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	if (!setsNotify(text)) {
		backup(d, path);
		// A top-level key must come before any [table], so it goes first.
		writeFileSync(path, `${CODEX_NOTIFY_COMMENT}\n${line}\n${text}`);
		d.activity.record(
			"file",
			"Told Codex to send a status update after each turn",
			{ file: tilde(d.home, path), change: `added the line ${line}` },
		);
	} else if (!text.split("\n").includes(line)) return;
	keepRecord(d.home, "codex", path, {
		path,
		created,
		lines: [CODEX_NOTIFY_COMMENT, line],
	});
}

/** What taking the hooks out of one file means, in words. */
function planTakeOut(home: string, f: InstalledFile): Change[] {
	const file = tilde(home, f.path);
	return f.json
		? f.json.map((a) => ({
				file,
				text: `take out "${a.command}" on ${a.event}`,
			}))
		: (f.lines ?? [])
				.filter((l) => !l.startsWith("#"))
				.map((l) => ({ file, text: `take out the line ${l}` }));
}

/** What `remove` would take out, without changing anything. */
export function planRemove(home: string, tool: Tool): Change[] {
	return [...recorded(home, tool), ...cameBack(home, tool)].flatMap((f) =>
		isAway(home, tool, dirname(f.path))
			? [
					{
						file: tilde(home, f.path),
						text: "its folder is not there now, so nothing can be taken out; run this again when it is back",
					},
				]
			: planTakeOut(home, f),
	);
}

/** The groups without one command; a group left empty goes too. */
function withoutHook(
	groups: Group[],
	a: { matcher?: string; command: string },
): Group[] {
	const kept: Group[] = [];
	for (const g of groups) {
		if ((g.matcher ?? undefined) === a.matcher && Array.isArray(g.hooks))
			g.hooks = g.hooks.filter((h) => h?.command !== a.command);
		if (!Array.isArray(g.hooks) || g.hooks.length > 0) kept.push(g);
	}
	return kept;
}

/** Takes out exactly what install added; returns what changed. */
export function remove(d: HookDeps, tool: Tool): Change[] {
	return removeEach(d, tool).changes;
}

/**
 * Takes the hooks out of every settings folder. A file that cannot be read
 * or changed stays recorded, so a later remove can try; one whose folder is
 * not there now is set aside until it is back.
 */
export function removeEach(d: HookDeps, tool: Tool): Outcome {
	const out: Outcome = {
		changes: planRemove(d.home, tool),
		skipped: [],
		away: [],
	};
	const named = readManifest(d.home);
	if (named.folders?.[tool]) {
		delete named.folders[tool];
		writeManifest(d.home, named);
	}
	for (const f of [...recorded(d.home, tool), ...cameBack(d.home, tool)]) {
		const file = tilde(d.home, f.path);
		if (isAway(d.home, tool, dirname(f.path))) {
			keepRecord(d.home, tool, f.path, null);
			const m = readManifest(d.home);
			m.away = { ...m.away, [tool]: [...(m.away?.[tool] ?? []), f] };
			writeManifest(d.home, m);
			out.away.push(file);
			continue;
		}
		try {
			if (!takeOut(d, tool, f)) out.skipped.push({ file, why: UNREADABLE });
		} catch (e) {
			out.skipped.push({ file, why: reason(e) });
		}
	}
	return out;
}

/** A link is the person's: its file is emptied, and the link kept. */
const isLink = (path: string): boolean => lstatSync(path).isSymbolicLink();

/** Keeps what was taken out, so a copy of it is known for the helper's. */
function retire(home: string, tool: Tool, f: InstalledFile): void {
	const m = readManifest(home);
	const was = m.retired?.[tool] ?? { json: [], lines: [] };
	const json = new Map(
		[...was.json, ...(f.json ?? [])].map((e) => [
			`${e.event}\n${e.matcher ?? ""}\n${e.command}`,
			e,
		]),
	);
	m.retired = {
		...m.retired,
		[tool]: {
			// The newest: enough for many moves of the helper.
			json: [...json.values()].slice(-200),
			lines: [...new Set([...was.lines, ...(f.lines ?? [])])].slice(-40),
		},
	};
	writeManifest(home, m);
}

/** Takes the hooks out of one file; false when some had to stay. */
function takeOut(d: HookDeps, tool: Tool, f: InstalledFile): boolean {
	let stuck: NonNullable<InstalledFile["json"]> = [];
	retire(d.home, tool, f);
	if (!existsSync(f.path)) {
		keepRecord(d.home, tool, f.path, null);
		return true;
	}
	if (f.json) {
		const json = readJson(f.path);
		if (json === null) return false;
		const own = json[section(tool)];
		// Changed by hand to something else: not the helper's to touch.
		if (own !== undefined && !isRecord(own)) return false;
		backup(d, f.path);
		const hooks = (own ?? {}) as Record<string, unknown[]>;
		const held = (a: { event: string }) =>
			hooks[a.event] !== undefined && !Array.isArray(hooks[a.event]);
		stuck = f.json.filter(held);
		for (const a of f.json) {
			if (held(a)) continue;
			const kept = isFlat(tool)
				? listOf<HookEntry>(hooks, a.event).filter(
						(h) => h?.command !== a.command,
					)
				: withoutHook(listOf<Group>(hooks, a.event), a);
			if (kept.length > 0) hooks[a.event] = kept;
			else delete hooks[a.event];
		}
		if (Object.keys(hooks).length > 0) json[section(tool)] = hooks;
		else delete json[section(tool)];
		// The version stays while a person's own hooks need it.
		if (f.version && json[section(tool)] === undefined) delete json.version;
		if (f.created && Object.keys(json).length === 0 && !isLink(f.path))
			rmSync(f.path);
		else writeFileSync(f.path, `${JSON.stringify(json, null, 2)}\n`);
	} else if (f.lines) {
		backup(d, f.path);
		const lines = new Set(f.lines);
		const text = readFileSync(f.path, "utf8")
			.split("\n")
			.filter((l) => !lines.has(l))
			.join("\n");
		if (f.created && text.trim() === "" && !isLink(f.path)) rmSync(f.path);
		else writeFileSync(f.path, text);
	}
	keepRecord(
		d.home,
		tool,
		f.path,
		stuck.length > 0 ? { ...f, json: stuck } : null,
	);
	d.activity.record(
		"file",
		`Took Musterward's hooks out of ${toolName(tool)}`,
		{
			file: tilde(d.home, f.path),
			change: f.json
				? `took out ${f.json.length - stuck.length} hook entries`
				: "took out the notify line",
		},
	);
	return stuck.length === 0;
}

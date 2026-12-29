import { basename, dirname, join } from "node:path";

/**
 * The coding tools mw-push can hook into: their names, and where each one
 * keeps its hooks and its instructions for the agent. What the hooks are is
 * in hooks.ts.
 *
 * Grok Build was called Cursor until November 2026. It keeps the ~/.cursor
 * folder, and its terminal tool (`grok`, ~/.grok) reads the same hook file.
 */

export const CODING_TOOLS = [
	"claude-code",
	"codex",
	"grok-build",
	"antigravity",
] as const;

export type CodingTool = (typeof CODING_TOOLS)[number];

type Facts = {
	name: string;
	/** The file its hooks are in, under the home folder. */
	hooks: readonly string[];
	/** Its instructions for the agent, or null when it has no such file. */
	instructions: readonly string[] | null;
	/** Folders under the home folder, and programs, that show it is here. */
	folders: readonly string[];
	programs: readonly string[];
};

const TOOL_FACTS: Record<CodingTool, Facts> = {
	"claude-code": {
		name: "Claude Code",
		hooks: [".claude", "settings.json"],
		instructions: [".claude", "CLAUDE.md"],
		folders: [".claude"],
		programs: ["claude"],
	},
	codex: {
		name: "Codex",
		hooks: [".codex", "hooks.json"],
		instructions: [".codex", "AGENTS.md"],
		folders: [".codex"],
		programs: ["codex"],
	},
	"grok-build": {
		name: "Grok Build",
		hooks: [".cursor", "hooks.json"],
		// Its rules for every project are kept in its settings, not in a file.
		instructions: null,
		folders: [".cursor", ".grok"],
		programs: ["grok", "cursor"],
	},
	antigravity: {
		name: "Antigravity",
		hooks: [".gemini", "config", "hooks.json"],
		instructions: [".gemini", "GEMINI.md"],
		// ~/.gemini alone is also another tool's.
		folders: [".gemini/antigravity-cli"],
		programs: ["agy"],
	},
};

/** The tools, for a sentence that names what was looked for. */
export const TOOLS_IN_WORDS =
	"Claude Code, Codex, Grok Build (formerly Cursor) or Antigravity";

export function isCodingTool(v: string | undefined): v is CodingTool {
	return (CODING_TOOLS as readonly (string | undefined)[]).includes(v);
}

/** A tool's name as its makers write it. */
export const toolName = (t: CodingTool): string => TOOL_FACTS[t].name;

export const hooksFile = (home: string, t: CodingTool): string =>
	join(home, ...TOOL_FACTS[t].hooks);

export function instructionsFile(home: string, t: CodingTool): string | null {
	const parts = TOOL_FACTS[t].instructions;
	return parts ? join(home, ...parts) : null;
}

/**
 * The tools that can be started with a settings folder of its own for each
 * account, and the variable that names it.
 */
export const FOLDER_SETTING: Partial<Record<CodingTool, string>> = {
	"claude-code": "CLAUDE_CONFIG_DIR",
	codex: "CODEX_HOME",
};

/** The folder a tool uses when none is named. */
export const usualFolder = (home: string, t: CodingTool): string =>
	dirname(hooksFile(home, t));

/** The same file as in the usual folder, in another settings folder. */
export const inFolder = (folder: string, file: string): string =>
	join(folder, basename(file));

export const toolFolders = (t: CodingTool): readonly string[] =>
	TOOL_FACTS[t].folders;
export const toolPrograms = (t: CodingTool): readonly string[] =>
	TOOL_FACTS[t].programs;

/**
 * Tools that read a hook's standard output as JSON and do not say that
 * nothing is allowed: `mw-push session` answers them with `{}`.
 */
export const answersWithJson = (t: string): boolean =>
	t === "grok-build" || t === "antigravity";

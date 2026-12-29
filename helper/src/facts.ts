import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir, release } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import type { Activity } from "./activity.ts";
import { normaliseRepository } from "./intake/repository.ts";
import { type ProcessRunner, runProcess } from "./proc.ts";
import {
	CODING_TOOLS,
	type CodingTool,
	toolFolders,
	toolName,
	toolPrograms,
} from "./tools.ts";

/**
 * What the helper reads about this computer when it connects, each
 * step recorded in the activity log:
 *
 *   * the computer's name: `scutil --get ComputerName` on macOS, `hostname`
 *     elsewhere;
 *   * the OS: `sw_vers -productVersion` on macOS, else Node's own report;
 *   * the agent tools it finds (tools.ts), such as Claude Code (~/.claude, or
 *     `claude` on the PATH) and Codex (~/.codex, or `codex`), by looking for
 *     those folders and files only;
 *   * the git repositories in the folders you name with --projects (or the
 *     current folder): each folder that is a repository, or holds them one
 *     or two levels down, read with `git remote get-url origin`.
 *
 * Nothing else is read: no file contents, no history, no code.
 */

const RUN_TIMEOUT_MS = 3_000;
const MAX_PROJECTS = 200;
const SKIP = new Set(["node_modules", ".git", "Library", ".Trash"]);

export type FactDeps = {
	platform: NodeJS.Platform;
	home: string;
	env: Record<string, string | undefined>;
	run?: ProcessRunner;
	activity: Activity;
};

export type Project = { name: string; repository: string | null };

/** Runs a command without a shell and records it, with its folder. */
export async function logged(
	d: FactDeps,
	summary: string,
	bin: string,
	args: string[],
	cwd?: string,
): Promise<{ code: number; stdout: string }> {
	const run = d.run ?? runProcess;
	const r = await run(bin, args, {
		timeoutMs: RUN_TIMEOUT_MS,
		...(cwd ? { cwd } : {}),
	});
	d.activity.record("command", summary, {
		command: [bin, ...args].join(" "),
		...(cwd ? { folder: tilde(d.home, cwd) } : {}),
		exit: r.code,
	});
	return r;
}

/** A path with the home folder shown as ~. */
export function tilde(home: string, p: string): string {
	return p === home || p.startsWith(`${home}/`)
		? `~${p.slice(home.length)}`
		: p;
}

function oneLine(s: string, max: number): string {
	return s
		.replace(/[\r\n\t]+/g, " ")
		.trim()
		.slice(0, max);
}

export async function computerName(d: FactDeps): Promise<string> {
	const r =
		d.platform === "darwin"
			? await logged(d, "Read this computer's name", "scutil", [
					"--get",
					"ComputerName",
				])
			: await logged(d, "Read this computer's name", "hostname", []);
	const name = r.code === 0 ? oneLine(r.stdout, 80) : "";
	return name === "" ? "Computer" : name;
}

export async function osName(d: FactDeps): Promise<string> {
	if (d.platform === "darwin") {
		const r = await logged(d, "Read the macOS version", "sw_vers", [
			"-productVersion",
		]);
		const v = r.code === 0 ? oneLine(r.stdout, 20) : "";
		return v ? `macOS ${v}` : "macOS";
	}
	return oneLine(`${d.platform} ${release()}`, 80);
}

function onPath(env: Record<string, string | undefined>, bin: string): boolean {
	for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
		try {
			if (statSync(join(dir, bin)).isFile()) return true;
		} catch {
			// Not here.
		}
	}
	return false;
}

/** The coding tools here, by their folders in your home or their programs on the PATH. */
export function detectTools(d: FactDeps): CodingTool[] {
	const found: CodingTool[] = [];
	for (const tool of CODING_TOOLS) {
		const folders = toolFolders(tool);
		const has =
			folders.some((f) => existsSync(join(d.home, f))) ||
			toolPrograms(tool).some((p) => onPath(d.env, p));
		d.activity.record(
			"file",
			has ? `Found ${toolName(tool)}` : `${toolName(tool)} not found`,
			{
				file: folders.map((f) => `~/${f}`).join(", "),
				change: "looked for it (nothing read)",
			},
		);
		if (has) found.push(tool);
	}
	return found;
}

/** Folders that are git repositories: the folder itself, or one or two levels down. */
export function repositoryFolders(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string, depth: number) => {
		if (out.length >= MAX_PROJECTS) return;
		if (existsSync(join(dir, ".git"))) {
			out.push(dir);
			return;
		}
		if (depth === 0) return;
		let names: string[];
		try {
			names = readdirSync(dir).sort();
		} catch {
			return;
		}
		for (const n of names) {
			if (n.startsWith(".") || SKIP.has(n)) continue;
			const p = join(dir, n);
			try {
				if (statSync(p).isDirectory()) walk(p, depth - 1);
			} catch {
				// Unreadable: skipped.
			}
		}
	};
	walk(resolve(root), 2);
	return out;
}

/** The repository of one folder: `git remote get-url origin`, normalised. */
export async function gitRemote(
	d: FactDeps,
	folder: string,
): Promise<string | null> {
	const r = await logged(
		d,
		`Read the address of ${basename(folder)}'s repository`,
		"git",
		["remote", "get-url", "origin"],
		folder,
	);
	return r.code === 0 ? normaliseRepository(r.stdout.trim()) : null;
}

export async function findProjects(
	d: FactDeps,
	roots: string[],
): Promise<Project[]> {
	const seen = new Set<string>();
	const projects: Project[] = [];
	for (const root of roots) {
		d.activity.record("file", `Looked for projects in ${basename(root)}`, {
			file: tilde(d.home, resolve(root)),
			change: "listed folder names (no file read)",
		});
		for (const folder of repositoryFolders(root)) {
			if (seen.has(folder) || projects.length >= MAX_PROJECTS) continue;
			seen.add(folder);
			projects.push({
				name: oneLine(basename(folder), 100),
				repository: await gitRemote(d, folder),
			});
		}
	}
	return projects;
}

/** The home folder Node reports, for the default deps. */
export const defaultHome = homedir;

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ProcessRunner, runProcess } from "./proc.ts";

/**
 * How coding tools and the background helper start this helper:
 * by absolute path, never by PATH, which tools started from the Dock or
 * Spotlight often lack. The launcher the install script writes,
 * ~/.local/bin/mw-push, holds the absolute path of the node it was
 * installed with; when it is not there (or is not Musterward's), node and
 * this helper's own bin are named directly.
 */

export function helperBin(): string {
	return fileURLToPath(new URL("../bin/mw-push", import.meta.url));
}

export function launcherPath(home: string): string {
	return join(home, ".local", "bin", "mw-push");
}

/** Whether a file is a launcher the install script wrote. */
export function isOurLauncher(path: string): boolean {
	try {
		return readFileSync(path, "utf8").includes(
			".musterward/helper/bin/mw-push",
		);
	} catch {
		return false;
	}
}

/** The program and arguments that start this helper. */
export function helperArgv(home: string): string[] {
	const launcher = launcherPath(home);
	if (existsSync(launcher) && isOurLauncher(launcher)) return [launcher];
	return [process.execPath, helperBin()];
}

/** A word for a shell command line, quoted when it needs to be. */
export function shQuote(s: string): string {
	return /^[A-Za-z0-9_./=:-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The helper's command line with these arguments, for a hook. */
export function helperCommand(argv: string[], args: string): string {
	return `${argv.map(shQuote).join(" ")} ${args}`;
}

/**
 * Starts the helper once, the way the hooks will (`<launcher> version`), so
 * `hooks install` can say whether coding tools will be able to run it.
 */
export async function selfTest(
	argv: string[],
	run: ProcessRunner = runProcess,
): Promise<boolean> {
	const [bin, ...rest] = argv;
	if (!bin) return false;
	const r = await run(bin, [...rest, "version"], { timeoutMs: 10_000 });
	return r.code === 0 && /^\d+\.\d+\.\d+/.test(r.stdout.trim());
}

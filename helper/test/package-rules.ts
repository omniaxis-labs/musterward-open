import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { expect } from "vitest";

/**
 * What the helper's source may do, as rules a test applies to a list of
 * files: only Node's own modules, processes started from one place and only
 * for named programs, and no host it was not given.
 */

export const root = join(import.meta.dirname, "..");
export const src = join(root, "src");
export const bin = join(root, "bin", "mw-push");

const read = (f: string) => readFileSync(f, "utf8");

/** Every source file under a folder. */
export function sources(dir = src): string[] {
	return readdirSync(dir).flatMap((n) => {
		const p = join(dir, n);
		return statSync(p).isDirectory()
			? sources(p)
			: p.endsWith(".ts")
				? [p]
				: [];
	});
}

/** The source files `mw-push` runs: its own and every one they import. */
export function reached(): string[] {
	const seen = new Set<string>();
	const follow = (f: string) => {
		if (seen.has(f)) return;
		seen.add(f);
		for (const m of read(f).matchAll(
			/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g,
		))
			follow(normalize(join(dirname(f), m[1] ?? "")));
	};
	follow(bin);
	return [...seen].filter((f) => f !== bin);
}

/** Only Node built-ins and the package's own files are imported. */
export function importsOnlyItsOwn(files: string[]): void {
	for (const f of files) {
		const text = read(f);
		const specs = [
			...text.matchAll(
				/(?:^|\s)(?:import|export)\b[^'"]*?from\s+["']([^"']+)["']/gm,
			),
			...text.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g),
			// An import for its side effects alone.
			...text.matchAll(/^\s*import\s+["']([^"']+)["']/gm),
		].map((m) => m[1] ?? "");
		expect(text, f).not.toMatch(/\brequire\s*\(|createRequire/);
		for (const s of specs)
			expect(s.startsWith("node:") || s.startsWith("."), `${f}: ${s}`).toBe(
				true,
			);
	}
}

/**
 * Processes start in proc.ts alone, which loads node:child_process only when
 * it is needed; exactly the files in `users` use it, and only to run
 * `programs`.
 */
export function startsOnly(
	files: string[],
	users: string[],
	programs: string[],
): void {
	const started = new Set<string>();
	for (const f of files) {
		const text = read(f);
		expect(text, f).not.toMatch(/from\s+["']node:child_process["']/);
		if (f.endsWith("proc.ts"))
			expect(text).toMatch(/import\(\s*["']node:child_process["']\s*\)/);
		else expect(text, f).not.toContain("child_process");
		const usesProc = /from\s+["']\.\/proc\.ts["']/.test(text);
		expect(usesProc, f).toBe(users.some((u) => f.endsWith(`/${u}`)));
		for (const m of text.matchAll(
			/(?:run|runProcess|logged\([^,]+,[^,]+,)\s*\(?\s*"([a-z_/]+)"\s*,\s*\[/g,
		))
			started.add(m[1] ?? "");
	}
	for (const p of started) expect(programs).toContain(p);
}

/** No way to update itself, or to reach a host it was not given. */
export function namesNoHost(files: string[]): void {
	for (const f of files) {
		const text = read(f);
		expect(text, f).not.toMatch(/https?:\/\/[a-z0-9[]/i);
		// IP literals, apart from the loopback addresses the origin check
		// allows plain http for.
		const ips = [
			...text.matchAll(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w.])/g),
			...text.matchAll(/\[[0-9a-f]*:[0-9a-f:.]*\]/gi),
		].map((m) => m[0]);
		for (const ip of ips)
			expect(ip === "127.0.0.1" || ip === "[::1]", `${f}: ${ip}`).toBe(true);
		expect(text, f).not.toMatch(/\bnpm\b|self-?update|registry/i);
	}
}

/** The open helper's files that start a process, and what they start. */
export const PROCESS_USERS = [
	// The macOS Keychain (security).
	"keys.ts",
	// git, for the branch and the remote.
	"config.ts",
	"index.ts",
	// scutil or hostname, sw_vers and git, when connecting.
	"facts.ts",
	// launchctl.
	"service.ts",
	// The hooks self-test.
	"launcher.ts",
	// The question on macOS when no terminal is open (osascript).
	"requests.ts",
	// The macOS file picker and list for the work file.
	"workfile.ts",
];
export const PROGRAMS = [
	"git",
	"scutil",
	"hostname",
	"sw_vers",
	"launchctl",
	"osascript",
];

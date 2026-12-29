import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Activity } from "./activity.ts";
import { privateDir } from "./files.ts";
import { helperArgv } from "./launcher.ts";
import { type ProcessRunner, runProcess } from "./proc.ts";

/**
 * mw-push service install | remove (macOS): a LaunchAgent, which macOS
 * starts when you log in and restarts if it stops, running `mw-push sync
 * --watch`. That loop, once a minute: sends any status updates kept while
 * offline, tells Musterward how this computer is set up, sends the activity
 * log, and (with --board) brings in a local board file whenever it changes.
 *
 * The one file is ~/Library/LaunchAgents/com.musterward.helper.plist, and
 * the one command `launchctl bootstrap` (or `bootout` to stop it). Remove
 * stops it and deletes the file; nothing else is left behind.
 */

export const SERVICE_LABEL = "com.musterward.helper";

export function plistPath(home: string): string {
	return join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

export function serviceOn(home: string): boolean {
	return existsSync(plistPath(home));
}

const xml = (s: string) =>
	s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

/**
 * The LaunchAgent: the helper by its launcher (which names the node it was
 * installed with, so an upgrade of node elsewhere does not break it)
 * and the sync loop. macOS restarts it only when it stops with an
 * error, so a computer that is not connected does not start it every few
 * seconds.
 */
export function plist(input: {
	argv: string[];
	home: string;
	board?: string;
}): string {
	const args = [
		...input.argv,
		"sync",
		"--watch",
		...(input.board ? ["--board", input.board] : []),
	];
	const log = join(input.home, ".musterward", "log", "service.log");
	return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${SERVICE_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${args.map((a) => `\t\t<string>${xml(a)}</string>`).join("\n")}
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ProcessType</key>
	<string>Background</string>
	<key>StandardErrorPath</key>
	<string>${xml(log)}</string>
</dict>
</plist>
`;
}

export type ServiceDeps = {
	home: string;
	platform: NodeJS.Platform;
	uid: number;
	activity: Activity;
	run?: ProcessRunner;
	/** How the plist starts the helper; by default helperArgv(home). */
	argv?: string[];
};

async function launchctl(d: ServiceDeps, summary: string, args: string[]) {
	const r = await (d.run ?? runProcess)("launchctl", args, {
		timeoutMs: 5_000,
	});
	d.activity.record("command", summary, {
		command: ["launchctl", ...args].join(" "),
		exit: r.code,
	});
	return r.code;
}

export type ServiceResult = { ok: boolean; message: string };

export async function installService(
	d: ServiceDeps,
	board?: string,
): Promise<ServiceResult> {
	if (d.platform !== "darwin")
		return {
			ok: false,
			message:
				"Keeping the helper running in the background is available on macOS for now. On this computer, run: mw-push sync --watch",
		};
	const path = plistPath(d.home);
	if (existsSync(path))
		await launchctl(d, "Stopped the background helper to restart it", [
			"bootout",
			`gui/${d.uid}/${SERVICE_LABEL}`,
		]);
	privateDir(d.home, "log");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		plist({
			argv: d.argv ?? helperArgv(d.home),
			home: d.home,
			...(board ? { board } : {}),
		}),
		{ mode: 0o644 },
	);
	d.activity.record("file", "Added the background helper", {
		file: path.replace(d.home, "~"),
		change: "created; runs mw-push sync --watch when you log in",
	});
	const code = await launchctl(d, "Started the background helper", [
		"bootstrap",
		`gui/${d.uid}`,
		path,
	]);
	return code === 0
		? {
				ok: true,
				message:
					"The helper now runs in the background, starts when you log in, and keeps trying when you are offline. Stop it with: mw-push service remove",
			}
		: {
				ok: false,
				message: `The file is in place but macOS did not start it (launchctl exit ${code}). Log out and in, or run: mw-push service remove`,
			};
}

export async function removeService(d: ServiceDeps): Promise<ServiceResult> {
	const path = plistPath(d.home);
	if (!existsSync(path))
		return { ok: true, message: "The background helper is not installed." };
	if (d.platform === "darwin")
		await launchctl(d, "Stopped the background helper", [
			"bootout",
			`gui/${d.uid}/${SERVICE_LABEL}`,
		]);
	rmSync(path, { force: true });
	d.activity.record("file", "Removed the background helper", {
		file: path.replace(d.home, "~"),
		change: "deleted",
	});
	return { ok: true, message: "The background helper is stopped and removed." };
}

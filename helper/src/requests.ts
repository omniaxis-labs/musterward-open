import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Activity } from "./activity.ts";
import { readConfig, writeConfig } from "./config.ts";
import type { PortalRequest, RequestUpdate } from "./device.ts";
import { musterwardDir, privateDir, writeFileAtomic } from "./files.ts";
import { type ProcessRunner, runProcess } from "./proc.ts";
import { PlainUi, type Ui } from "./ui.ts";

/**
 * Steps the portal asks this computer to take:
 * turn on live updates, bring in past work, keep running in the background.
 * The background helper picks each one up with its report, shows the person
 * at the computer exactly what it will do, and does it only after a yes
 * there: in the terminal when there is one, else (macOS) in a small window
 * from the system. A yes counts for that kind of step, for this connection
 * only: it is forgotten when the person undoes the step (hooks
 * remove, service remove), and every yes is forgotten on disconnecting or
 * connecting again. A remembered step still says here that it is running,
 * and is logged. Without anyone to ask, nothing is done and the portal is
 * told it is waiting. The portal never names a file: bringing in past work
 * uses only the file chosen on this computer.
 */

export const STEP_WORDS: Record<PortalRequest["kind"], string> = {
	hooks_install: "Turn on live updates",
	history_import: "Bring in past work",
	service_install: "Keep the helper running in the background",
	board_sync_stop: "Stop keeping the work file in sync",
};

/** Steps that only take something away, so they need no yes (stopping). */
const NO_YES_NEEDED = new Set<PortalRequest["kind"]>(["board_sync_stop"]);

/**
 * v3: only steps that change settings are remembered. A v2
 * record, from a helper that also remembered bringing in past work, is
 * read with that dropped. `tools` is which coding tools the yes to the
 * hooks covered; a record without it is from a helper that knew two.
 */
type Approvals = {
	v: 2 | 3;
	pairing: string;
	kinds: string[];
	tools?: string[];
};
const FIRST_TOOLS = ["claude-code", "codex"];
const REMEMBERED = new Set(["hooks_install", "service_install"]);

function approvalsPath(home: string): string {
	return join(musterwardDir(home), "approvals.json");
}

/** The kinds of step allowed before, for this connection only. */
export function approvedKinds(home: string): Set<string> {
	return new Set(
		(readApprovals(home)?.kinds ?? []).filter((k) => REMEMBERED.has(k)),
	);
}

/** The coding tools the yes to the hooks covered. */
function approvedTools(home: string): Set<string> {
	const a = readApprovals(home);
	if (!a?.kinds.includes("hooks_install")) return new Set();
	return new Set(Array.isArray(a.tools) ? a.tools : FIRST_TOOLS);
}

function readApprovals(home: string): Approvals | null {
	const pairing = readConfig(home).pairing_id;
	if (!pairing) return null;
	try {
		const a = JSON.parse(
			readFileSync(approvalsPath(home), "utf8"),
		) as Approvals;
		if (
			(a.v !== 2 && a.v !== 3) ||
			a.pairing !== pairing ||
			!Array.isArray(a.kinds)
		)
			return null;
		return a;
	} catch {
		return null;
	}
}

function saveApprovals(
	home: string,
	kinds: Set<string>,
	tools: Set<string>,
): void {
	let pairing = readConfig(home).pairing_id;
	if (!pairing) {
		pairing = randomUUID();
		writeConfig(home, { pairing_id: pairing });
	}
	privateDir(home);
	writeFileAtomic(
		approvalsPath(home),
		`${JSON.stringify({ v: 3, pairing, kinds: [...kinds].filter((k) => REMEMBERED.has(k)), tools: kinds.has("hooks_install") ? [...tools] : [] })}\n`,
	);
}

function approve(home: string, kind: string, tools: string[]): void {
	const covered = new Set([...approvedTools(home), ...tools]);
	saveApprovals(home, approvedKinds(home).add(kind), covered);
}

/**
 * Forgets a yes: for one kind (the person undid that step), or every one
 * (disconnected, or connected again).
 */
export function forgetApprovals(home: string, kind?: string): void {
	if (kind === undefined) {
		rmSync(approvalsPath(home), { force: true });
		return;
	}
	const kinds = approvedKinds(home);
	const tools = approvedTools(home);
	if (kinds.delete(kind)) saveApprovals(home, kinds, tools);
}

/** Text for an AppleScript string: cut first, then escaped. */
const appleText = (s: string) =>
	s.slice(0, 900).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export type AskDeps = {
	home: string;
	platform: NodeJS.Platform;
	activity: Activity;
	confirm?: (question: string, o?: { default?: boolean }) => Promise<boolean>;
	err: (line: string) => void;
	run?: ProcessRunner;
	/** The dashboard or plain lines (ui.ts), when a command opened one. */
	ui?: Ui;
};

/**
 * Says here that a step allowed before is running: in the
 * terminal, and on macOS as a notification too. Logged by the caller.
 */
export async function tellHere(
	d: AskDeps,
	title: string,
	lines: string[],
): Promise<void> {
	d.err(`Musterward is doing what you allowed before: ${title}`);
	for (const l of lines) d.err(`  ${l}`);
	if (d.platform !== "darwin") return;
	const r = await (d.run ?? runProcess)(
		"osascript",
		[
			"-e",
			`display notification "${appleText(lines.join(" "))}" with title "Musterward" subtitle "${appleText(title)}"`,
		],
		{ timeoutMs: 10_000 },
	);
	d.activity.record("command", "Showed a notification on this computer", {
		command: "osascript -e 'display notification …'",
		exit: r.code,
	});
}

/** Yes, no, or nobody to ask. */
export async function askHere(
	d: AskDeps,
	title: string,
	lines: string[],
): Promise<"yes" | "no" | "nobody"> {
	const ui =
		d.ui ??
		new PlainUi({ err: d.err, ...(d.confirm ? { confirm: d.confirm } : {}) });
	const a = await ui.ask({
		title: `Musterward asks: ${title}`,
		lines,
		question: "Allow this?",
		default: false,
	});
	if (a !== null) return a ? "yes" : "no";
	if (d.platform !== "darwin") return "nobody";
	const text = `Musterward asks: ${title}\n\n${lines.join("\n")}`;
	const args = [
		"-e",
		`display dialog "${appleText(text)}" with title "Musterward" buttons {"Not now", "Allow"} default button "Not now" cancel button "Not now" giving up after 600`,
	];
	const r = await (d.run ?? runProcess)("osascript", args, {
		timeoutMs: 610_000,
	});
	d.activity.record("command", "Asked the person at this computer", {
		command: "osascript -e 'display dialog …'",
		question: title,
		exit: r.code,
	});
	if (r.code !== 0) return r.code === 1 ? "no" : "nobody";
	return /button returned:Allow/.test(r.stdout) ? "yes" : "no";
}

export type StepRunner = {
	/** The coding tools the step would change; a remembered yes must cover each. */
	tools?(r: PortalRequest): string[];
	/**
	 * What the step will do, line by line, before it is asked about. The first
	 * line says it whole: a dialog may show no more than the start.
	 */
	plan(r: PortalRequest, tools: string[]): Promise<string[] | string>;
	/** Does it, for the tools in the plan only; the words for the portal. */
	run(
		r: PortalRequest,
		tools: string[],
	): Promise<{ ok: boolean; message: string }>;
};

/** Handles the portal's requests; returns the updates to send back. */
export async function handleRequests(
	d: AskDeps,
	requests: PortalRequest[],
	runner: StepRunner,
	seen: Set<string>,
): Promise<RequestUpdate[]> {
	const updates: RequestUpdate[] = [];
	for (const r of requests) {
		if (seen.has(r.id)) continue;
		const title = STEP_WORDS[r.kind];
		d.ui?.add({ id: `request-${r.id}`, label: `Musterward asked: ${title}` });
		d.ui?.start(`request-${r.id}`, `Musterward asked: ${title}`);
		// Looked for once: a tool that appears later was not in the question.
		const tools = runner.tools?.(r) ?? [];
		const plan = await runner.plan(r, tools);
		if (typeof plan === "string") {
			// Nothing can be done (for example, no file to bring in).
			d.ui?.fail(`request-${r.id}`, "nothing to do here");
			updates.push({ id: r.id, state: "failed", message: plan });
			seen.add(r.id);
			continue;
		}
		let allowed =
			NO_YES_NEEDED.has(r.kind) ||
			(approvedKinds(d.home).has(r.kind) &&
				tools.every((t) => approvedTools(d.home).has(t)));
		if (allowed) {
			d.activity.record(
				"state",
				`Musterward asked to: ${title}. Allowed before, so going ahead`,
				{
					request: r.kind,
					plan,
				},
			);
			await tellHere(d, title, plan);
		} else {
			d.activity.record("state", `Musterward asked to: ${title}`, {
				request: r.kind,
				plan,
			});
			d.ui?.next(`Decide whether to allow: ${title}`);
			const a = await askHere(d, title, plan);
			d.ui?.next(null);
			if (a === "nobody") {
				d.ui?.wait(`request-${r.id}`, "Waiting for someone at the computer");
				updates.push({
					id: r.id,
					state: "asked",
					message:
						"Waiting for someone at the computer to allow it. They can run: mw-push sync",
				});
				continue;
			}
			if (a === "no") {
				d.ui?.skip(`request-${r.id}`, "you said not now");
				d.activity.record("state", `Not allowed on this computer: ${title}`, {
					request: r.kind,
				});
				updates.push({
					id: r.id,
					state: "declined",
					message: "The person at the computer said not now.",
				});
				seen.add(r.id);
				continue;
			}
			// Bringing in past work reads files and searches folders, so it is
			// asked about every time; the other steps only change
			// settings, and their yes is kept for this connection.
			if (r.kind !== "history_import") approve(d.home, r.kind, tools);
			allowed = true;
		}
		const done = await runner.run(r, tools);
		if (done.ok) d.ui?.done(`request-${r.id}`);
		else d.ui?.fail(`request-${r.id}`, done.message);
		updates.push({
			id: r.id,
			state: done.ok ? "done" : "failed",
			message: done.message.slice(0, 300),
		});
		seen.add(r.id);
	}
	return updates;
}

/** Whether a file the portal named can be brought in. */
export function readableFile(path: string | undefined): path is string {
	return typeof path === "string" && path !== "" && existsSync(path);
}

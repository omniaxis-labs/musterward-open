import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Activity, showDetail } from "./activity.ts";
import { addNote, planNote, planNoteRemove, removeNote } from "./agent-note.ts";
import { forgetBriefs } from "./briefs.ts";
import {
	clearConfig,
	readConfig,
	updateConfig,
	writeConfig,
} from "./config.ts";
import { helperVersion, runConnect } from "./connect.ts";
import { ingestOrigin, savedElsewhere } from "./destination.ts";
import {
	type DeviceAnswer,
	type DeviceReport,
	type RequestUpdate,
	reportDevice,
} from "./device.ts";
import { detectTools } from "./facts.ts";
import {
	awayFiles,
	type Change,
	hasSomethingToRemove,
	hooksOutdated,
	hooksState,
	installEach,
	planInstall,
	planRemove,
	remove,
	removeEach,
	type Tool,
} from "./hooks.ts";
import type { Deps } from "./index.ts";
import { deleteKey, initKey, type KeyStore, loadKey } from "./keys.ts";
import { helperArgv, selfTest } from "./launcher.ts";
import { notConnected } from "./local.ts";
import {
	forgetApprovals,
	handleRequests,
	readableFile,
	type StepRunner,
} from "./requests.ts";
import {
	installService,
	plistPath,
	removeService,
	serviceOn,
} from "./service.ts";
import { ingestUrl } from "./sign.ts";
import { acquireLock } from "./spool.ts";
import {
	CODING_TOOLS,
	FOLDER_SETTING,
	isCodingTool,
	TOOLS_IN_WORDS,
	toolName,
} from "./tools.ts";
import { PlainUi, type Question, safeText, type Ui } from "./ui.ts";
import { pickWorkFile, WORK_FILE_WORDS, workFileWords } from "./workfile.ts";

/**
 * The commands of the connect workflow:
 * connect, hooks, service, sync and activity. send, check and import are
 * in index.ts.
 */

export const SYNC_EVERY_MS = 60_000;
/** A key is renewed in its last 14 days. */
export const RENEW_WITHIN_MS = 14 * 86_400_000;

export function activityOf(d: Deps): Activity {
	d.activity ??= new Activity(d.home, d.now);
	return d.activity;
}

/** What the person sees (ui.ts): the dashboard, else plain lines. */
export function uiOf(d: Deps): Ui {
	d.ui ??= new PlainUi({
		err: d.err,
		...(d.confirm ? { confirm: d.confirm } : {}),
		...(d.readLine ? { readLine: d.readLine } : {}),
	});
	return d.ui;
}

/**
 * Opens the dashboard when this is a terminal that can show one; its
 * messages then go to the area under the dashboard and its questions into
 * the dashboard's box. Otherwise plain lines, as before.
 */
export function startUi(d: Deps, plain: boolean): Ui {
	const t = d.openUi?.(plain) ?? null;
	if (!t) return uiOf(d);
	d.ui = t;
	d.err = (line) => t.say(line);
	d.confirm = async (question, o) =>
		(await t.ask({ question, default: o?.default ?? false })) ?? false;
	return t;
}

/** The activity log's lines go under the dashboard, dimmed. */
function echoTo(d: Deps): (line: string) => void {
	const ui = uiOf(d);
	return (line) => ui.log(line);
}

export async function cmdConnect(argv: string[], d: Deps): Promise<number> {
	const [code, ...rest] = argv;
	const usage = (p: string) => {
		d.err(p);
		d.err(
			"Usage: mw-push connect <CODE> [--projects <folder>]... [--yes] [--ingest <origin>] [--portal <origin>] [--store keychain|file]",
		);
		return 2;
	};
	if (!code || code.startsWith("--"))
		return usage("Give the connection code Musterward shows.");
	const projects: string[] = [];
	let ingest: string | undefined;
	let portal: string | undefined;
	let store: string | undefined;
	let yes = false;
	let afterInstall = false;
	for (let i = 0; i < rest.length; i++) {
		const name = rest[i];
		if (name === "--yes") {
			yes = true;
			continue;
		}
		if (name === "--after-install") {
			afterInstall = true;
			continue;
		}
		const value = rest[i + 1];
		if (value === undefined) return usage(`${name} needs a value`);
		i++;
		if (name === "--projects") projects.push(value);
		else if (name === "--ingest") ingest = value;
		else if (name === "--portal") portal = value;
		else if (name === "--store") store = value;
		else return usage("Unknown option");
	}
	const s =
		store ??
		d.env.MW_KEY_STORE ??
		(d.platform === "darwin" ? "keychain" : "file");
	if (s !== "keychain" && s !== "file")
		return usage("--store must be keychain or file");
	if (s === "keychain" && d.platform !== "darwin")
		return usage("The Keychain is only on macOS; use --store file");
	const url = ingestUrl(ingest ?? ingestOrigin(d));
	if (!url.ok) return usage(url.problem);
	if (portal !== undefined && !/^https?:\/\/[^\s/?#]+$/.test(portal))
		return usage("--portal must be an origin, with no path");
	const cwd = d.cwd?.() ?? process.cwd();
	const roots = projects.map((p) => resolve(cwd, p));
	for (const r of roots)
		if (!existsSync(r) || !statSync(r).isDirectory())
			return usage("Each --projects must be a folder on this computer");
	activityOf(d);
	return runConnect(d, {
		code,
		ingest: url.url,
		...(portal ? { portal } : {}),
		projects: roots,
		// Without --projects, the current folder is offered, and only
		// looked in after a yes.
		offerFolder: roots.length === 0 ? cwd : null,
		yes,
		store: s as KeyStore,
		afterInstall,
		startService: async () => {
			const r = await installService(serviceDeps(d));
			d.err(r.message);
			return r.ok;
		},
	});
}

/** A label for a new key that is not in use yet. */
async function freeLabel(d: Deps, store: KeyStore): Promise<string | null> {
	for (let n = 2; n < 50; n++) {
		const label = `musterward-${n}`;
		const r = await initKey(d, label, store);
		if (r.ok) return label;
		if (r.code === 1) return null;
	}
	return null;
}

/** Where a key is kept, in words for the log. */
function keyPlace(d: Deps, label: string): string {
	return d.platform === "darwin" && d.env.MW_KEY_STORE !== "file"
		? `macOS Keychain, service musterward, account ${label}`
		: `~/.musterward/keys/${label}`;
}

/**
 * Renews this computer's key in its last 14 days, so updates do not
 * stop because a key ran out:
 * a new key pair, asked for with a request signed by the current key. The
 * new key is kept, and its label and public key written to the config,
 * before the request goes, and the same public key is sent again until
 * Musterward settles it: renewed (the config switches to the
 * new key and the old one is removed), not yet or not live (the new key is
 * removed). A key renewed by something else is an error the person is told
 * about. Logged and printed in plain words.
 */
export async function renewIfDue(
	d: Deps,
	answer: DeviceAnswer,
	origin: URL,
	signedWith: string,
): Promise<void> {
	if (
		!answer.keyExpiresAt ||
		answer.keyExpiresAt.getTime() - d.now() > RENEW_WITHIN_MS
	)
		return;
	// One renewal at a time on this computer, across every helper process;
	// another one under way is left to finish.
	const lock = acquireLock(
		{ home: d.home, now: d.now, pid: d.pid },
		{ dir: [], name: "renew.lock" },
	);
	if (!lock) return;
	try {
		await renewLocked(d, answer.keyExpiresAt, origin, signedWith);
	} finally {
		lock.release();
	}
}

/** The renewal itself, under the lock, from the config as it is now. */
async function renewLocked(
	d: Deps,
	keyExpiresAt: Date,
	origin: URL,
	signedWith: string,
): Promise<void> {
	const config = readConfig(d.home);
	// Another process renewed while this one waited: nothing to do.
	if (!config.key_id || !config.label || config.key_id !== signedWith) return;
	const answer = { keyExpiresAt };
	const act = activityOf(d);
	const store: KeyStore =
		d.platform === "darwin" && d.env.MW_KEY_STORE !== "file"
			? "keychain"
			: "file";
	// A renewal sent before and not settled: the same key again. Only a key
	// that is truly gone is replaced; one that cannot be read just now (a
	// Keychain that does not answer) is tried again later.
	let label =
		config.pending_label && config.pending_label !== config.label
			? config.pending_label
			: null;
	let k = label ? await loadKey(d, label) : null;
	if (label && k && !k.ok && k.reason !== "missing") {
		act.record(
			"error",
			"Could not read the new key for renewing this computer's key just now; it will try again",
			{ reason: k.reason },
		);
		return;
	}
	if (!k?.ok) {
		label = await freeLabel(d, store);
		k = label ? await loadKey(d, label) : null;
		if (label && k?.ok) {
			writeConfig(d.home, {
				pending_label: label,
				pending_public_key: String(k.key.export({ format: "jwk" }).x ?? ""),
			});
			act.record("file", "Made a new key to renew this computer's key", {
				file: keyPlace(d, label),
				change:
					"added; its public key is kept in ~/.musterward/config.json until Musterward answers",
			});
		}
	}
	const old = await loadKey(d, config.label);
	if (!label || !k?.ok || !old.ok) {
		act.record(
			"error",
			"Could not make a new key to renew this computer's key; it will try again",
			{ expires_at: answer.keyExpiresAt.toISOString() },
		);
		d.err(
			`This computer's key stops working on ${answer.keyExpiresAt.toDateString()}, and a new one could not be made. The helper will try again.`,
		);
		return;
	}
	const publicKey = String(k.key.export({ format: "jwk" }).x ?? "");
	const r = await reportDevice(
		{ now: d.now, fetch: d.fetch, timeout: d.timeout, activity: act },
		{
			origin,
			keyId: config.key_id,
			privateKey: old.key,
			renewPublicKey: publicKey,
		},
	);
	const settle = async () => {
		await deleteKey(d, label);
		clearConfig(d.home, ["pending_label", "pending_public_key"]);
	};
	if (!r.renewal) {
		// No answer: the new key stays, and is sent again next time.
		act.record(
			"error",
			"No answer from Musterward to renewing this computer's key; the same new key will be sent again",
			{ expires_at: answer.keyExpiresAt.toISOString() },
		);
		return;
	}
	if (r.renewal.outcome === "rotated") {
		await settle();
		act.record("state", "Your admin issued a new key for this computer", {
			outcome: "rotated",
		});
		d.err(
			"Your admin issued a new key for this computer, so this one was not renewed. Finish setting up the new key (mw-push config set key-id <its id>), or connect this computer again.",
		);
		return;
	}
	if (
		r.renewal.outcome === "already_renewed" ||
		r.renewal.outcome === "copied"
	) {
		await settle();
		act.record("error", "This computer's key was renewed by something else", {
			outcome: r.renewal.outcome,
		});
		d.err(
			"This computer's key was renewed by something else, so it may have been copied. Disconnect this computer in Musterward and connect it again.",
		);
		return;
	}
	if (r.renewal.outcome !== "renewed") {
		await settle();
		act.record(
			"state",
			r.renewal.outcome === "not_yet"
				? "Musterward says it is not yet time to renew this computer's key"
				: "Musterward says this computer's key can no longer be renewed",
			{ outcome: r.renewal.outcome },
		);
		return;
	}
	// One write switches to the new key, forgets the pending one and notes
	// the old one to remove; the old key goes only once that is on disk.
	updateConfig(
		d.home,
		{ key_id: r.renewal.keyId, label, retired_label: config.label },
		["pending_label", "pending_public_key"],
	);
	await deleteKey(d, config.label);
	clearConfig(d.home, ["retired_label"]);
	act.record(
		"file",
		`Renewed this computer's key; the new one works until ${r.renewal.expiresAt.toDateString()}`,
		{
			file: "~/.musterward/config.json",
			change: `key id ${r.renewal.keyId}, label ${label}; the old key was removed from this computer`,
		},
	);
	d.err(
		`Renewed this computer's key. It now works until ${r.renewal.expiresAt.toDateString()}.`,
	);
}

/**
 * Puts right what a crash in the middle of a renewal left: an
 * old key the config says to remove is removed, and a pending or retired
 * label that names the live key is forgotten, never acted on.
 */
export async function recoverRenewal(d: Deps): Promise<void> {
	const c = readConfig(d.home);
	if (c.pending_label && c.pending_label === c.label)
		clearConfig(d.home, ["pending_label", "pending_public_key"]);
	if (!c.retired_label) return;
	if (c.retired_label !== c.label && (await deleteKey(d, c.retired_label)))
		activityOf(d).record("file", "Removed the key a renewal replaced", {
			file: keyPlace(d, c.retired_label),
			change: "deleted",
		});
	clearConfig(d.home, ["retired_label"]);
}

/**
 * Tells Musterward how the computer is set up, with the activity log and
 * any updates on the portal's requests; renews the key when it is due.
 */
export async function sendReport(
	d: Deps,
	extra: Partial<DeviceReport> = {},
	updates: RequestUpdate[] = [],
): Promise<DeviceAnswer | "not_connected"> {
	await recoverRenewal(d);
	const config = readConfig(d.home);
	const url = ingestUrl(ingestOrigin(d));
	if (!config.key_id || !config.label || !url.ok || savedElsewhere(d))
		return "not_connected";
	const k = await loadKey(d, config.label);
	if (!k.ok)
		return {
			result: "failed",
			keyExpiresAt: null,
			requests: [],
			renewal: null,
		};
	const act = activityOf(d);
	const r = await reportDevice(
		{ now: d.now, fetch: d.fetch, timeout: d.timeout, activity: act },
		{
			origin: url.url,
			keyId: config.key_id,
			privateKey: k.key,
			report: {
				hooks: hooksState(d.home),
				service: serviceOn(d.home),
				hooks_outdated: Object.fromEntries(
					CODING_TOOLS.filter((t) => hooksState(d.home)[t]).map((t) => [
						t,
						hooksOutdated(d.home, t),
					]),
				),
				work_file: config.board_file
					? {
							...workFileWords(config.board_file),
							syncing: config.board_sync === true,
						}
					: null,
				...extra,
			},
			updates,
		},
	);
	if (r.result === "disconnected") await disconnected(d);
	if (r.result === "ok") await renewIfDue(d, r, url.url, config.key_id);
	return r;
}

/**
 * Musterward disconnected this computer: its hooks, background helper and
 * key come out, and the config forgets the key.
 */
async function disconnected(d: Deps): Promise<void> {
	const act = activityOf(d);
	d.err(
		"Musterward says this computer was disconnected. Taking out its hooks, background helper and key.",
	);
	for (const tool of CODING_TOOLS) {
		remove({ home: d.home, activity: act, now: d.now }, tool);
		// The agent note goes too: without a key its command cannot work.
		removeNote({ home: d.home, activity: act, now: d.now }, tool);
	}
	await removeService(serviceDeps(d));
	// Nothing allowed before carries over, nor the folders it
	// was allowed to look in, and nothing is kept in sync.
	forgetApprovals(d.home);
	forgetSyncConsent(d.home);
	if (!forgetBriefs(d.home))
		d.err(
			"The briefs kept on this computer could not be removed. Delete the folder ~/.musterward/briefs yourself.",
		);
	writeConfig(d.home, {
		board_sync: false,
		sync_stopped_at: new Date(d.now()).toISOString(),
	});
	const config = readConfig(d.home);
	if (config.pending_label) await deleteKey(d, config.pending_label);
	clearConfig(d.home, [
		"pending_label",
		"pending_public_key",
		"pairing_id",
		// An earlier "on" must not hide that updates have stopped being sent.
		...(config.local === "on" ? (["local"] as const) : []),
	]);
	if (config.label && (await deleteKey(d, config.label)))
		act.record("file", "Removed this computer's key", {
			file:
				d.platform === "darwin"
					? `macOS Keychain, service musterward, account ${config.label}`
					: `~/.musterward/keys/${config.label}`,
			change: "deleted",
		});
	writeConfig(d.home, { key_id: "", label: "" });
}

function serviceDeps(d: Deps) {
	return {
		home: d.home,
		platform: d.platform,
		uid: d.uid ?? process.getuid?.() ?? 0,
		activity: activityOf(d),
		...(d.run ? { run: d.run } : {}),
	};
}

function listChanges(d: Deps, changes: Change[]): void {
	for (const c of changes) d.err(`  ${c.file}: ${c.text}`);
}

/** More settings folders for a tool, one for each account (hooks.ts). */
type Folders = Partial<Record<Tool, string[]>>;

const isFolder = (p: string | undefined): p is string => {
	try {
		return p !== undefined && p !== "" && statSync(p).isDirectory();
	} catch {
		return false;
	}
};

const awayWords = (file: string): string =>
	`${file} was left as it was: its folder is not there now. Run this again when it is back.`;

/** Turns hooks on for the tools found; checks the helper starts the same way. */
async function installHooks(
	d: Deps,
	tools: Tool[],
	folders: Folders = {},
	repair = true,
): Promise<{ ok: boolean; message: string }> {
	const act = activityOf(d);
	const ui = uiOf(d);
	const argv = helperArgv(d.home);
	ui.start("change", "Adding the hooks; a copy of each file is kept first");
	const each = tools.map((t) => ({
		tool: t,
		...installEach(
			{
				home: d.home,
				activity: act,
				now: d.now,
				argv,
				folders: folders[t],
				repair,
			},
			t,
		),
	}));
	const leftOut = [
		...each.flatMap((e) =>
			e.skipped.map(
				(f) =>
					`Not added to ${toolName(e.tool)} (${f.file}): ${f.why}. Fix it, then run mw-push hooks install again.`,
			),
		),
		...each.flatMap((e) => e.away.map((f) => awayWords(f))),
	].join(" ");
	const failed = each.some((e) => e.skipped.length > 0);
	if (tools.every((t) => !hooksState(d.home)[t])) {
		ui.fail("change", "nothing was added");
		ui.skip("check", "nothing was added");
		return { ok: false, message: leftOut };
	}
	if (failed) ui.fail("change", "not every file could be changed");
	else ui.done("change");
	ui.start("check", "Starting the helper the way your coding tools will");
	const works = await selfTest(argv, d.run);
	act.record(
		works ? "command" : "error",
		works
			? "Checked that coding tools can start the helper"
			: "Coding tools may not be able to start the helper",
		{ command: [...argv, "version"].join(" "), exit: works ? 0 : 1 },
	);
	if (works) ui.done("check");
	else ui.fail("check", "the helper did not start");
	const on = failed
		? "Live updates are on for the rest."
		: "Live updates are on.";
	return works
		? {
				ok: !failed,
				message: `${leftOut ? `${leftOut} ` : ""}${
					notConnected(d)
						? `${on} See your work with: mw-push board.`
						: `${on} ${LIVE_UPDATES_WORDS}`
				}`,
			}
		: {
				ok: false,
				message:
					"The hooks are in place, but the helper did not start when tried the way your coding tools will. Run the install command again.",
			};
}

/**
 * What live updates send, in the words the portal uses too:
 * no more than this is promised.
 */
export const LIVE_UPDATES_WORDS =
	"When a session of your coding tool starts, finishes a turn or ends, it tells Musterward the repository and branch it is working on: the branch becomes a workstream (named from the branch, in development, on track) and a session that is working keeps it on track. Before each prompt and tool, Claude Code and Codex ask whether to run or pause. Stage, notes and next steps still come from your work file or from mw-push send.";

/** The same, on a computer that is not connected (local mode). */
export const LOCAL_UPDATES_WORDS =
	"When a session of your coding tool starts, finishes a turn or ends, the helper notes the repository and branch on this computer: the branch becomes a workstream on mw-push board. This computer is not connected to a workspace, so nothing is sent anywhere. Stage and notes come from mw-push send.";

const HOOK_STEPS = {
	install: [
		{ id: "find", label: "Find your coding tools" },
		{ id: "list", label: "List exactly what will change" },
		{ id: "answer", label: "Your answer" },
		{
			id: "change",
			label: "Make the changes (a copy of each file is kept first)",
		},
		{ id: "check", label: "Check your coding tools can start the helper" },
		{ id: "tell", label: "Tell Musterward" },
	],
	remove: [
		{ id: "find", label: "Find Musterward's hooks" },
		{ id: "list", label: "List exactly what will change" },
		{ id: "answer", label: "Your answer" },
		{
			id: "change",
			label: "Take the hooks out (a copy of each file is kept first)",
		},
		{ id: "tell", label: "Tell Musterward" },
	],
};

/** Marks every step not yet finished as skipped, with why. */
function skipRest(ui: Ui, ids: string[], why: string): void {
	for (const id of ids) ui.skip(id, why);
}

export async function cmdHooks(argv: string[], d: Deps): Promise<number> {
	const [verb, ...rest] = argv;
	const usage = (p?: string) => {
		if (p) d.err(p);
		d.err(
			"Usage: mw-push hooks install [--tool claude-code|codex|grok-build|antigravity] [--folder <settings folder>]... [--yes] [--plain]\n       mw-push hooks remove [--tool <tool>] [--yes] [--plain]",
		);
		return 2;
	};
	if (verb !== "install" && verb !== "remove") return usage();
	let yes = false;
	let only: Tool | undefined;
	const named: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === "--yes") yes = true;
		else if (rest[i] === "--tool") {
			const t = rest[++i];
			if (!isCodingTool(t))
				return usage(`--tool must be one of ${CODING_TOOLS.join(", ")}`);
			only = t;
		} else if (rest[i] === "--folder" && verb === "install") {
			const f = rest[++i];
			if (!isFolder(f))
				return usage(`--folder: ${f ?? "(none)"} is not a folder`);
			named.push(resolve(f));
		} else return usage("Unknown option");
	}
	if (named.length > 0 && !only)
		return usage("--folder needs --tool, to say which tool's folder it is");
	if (named.length > 0 && only && !FOLDER_SETTING[only])
		return usage("--folder is for Claude Code and Codex");
	const folders: Folders = only && named.length > 0 ? { [only]: named } : {};
	// Run from a terminal set up for one account, the tool's own setting says
	// which folder that account uses.
	if (verb === "install")
		for (const t of CODING_TOOLS) {
			const f = d.env[FOLDER_SETTING[t] ?? ""];
			if ((!only || only === t) && isFolder(f))
				folders[t] = [...(folders[t] ?? []), resolve(f)];
		}
	const act = activityOf(d);
	const ui = uiOf(d);
	const local = notConnected(d);
	if (local) act.localOnly = true;
	// With no workspace there is nobody to tell.
	const steps = HOOK_STEPS[verb].filter((s) => !local || s.id !== "tell");
	const title =
		verb === "install" ? "Turn on live updates" : "Turn off live updates";
	ui.plan(title, steps);
	if (verb === "install")
		d.err(local ? LOCAL_UPDATES_WORDS : LIVE_UPDATES_WORDS);
	const hd = { home: d.home, activity: act, now: d.now };
	ui.start("find");
	let tools: Tool[];
	if (only) tools = [only];
	else if (verb === "remove")
		tools = CODING_TOOLS.filter((t) => hasSomethingToRemove(d.home, t));
	else {
		const found = detectTools({ ...d, activity: act });
		// A tool whose own setting names a folder is here too.
		tools = CODING_TOOLS.filter((t) => found.includes(t) || folders[t]);
	}
	if (tools.length === 0) {
		ui.done("find", "none found");
		skipRest(
			ui,
			steps.slice(1).map((s) => s.id),
			"nothing to change",
		);
		d.err(
			verb === "install"
				? `None of ${TOOLS_IN_WORDS} was found on this computer, so there is nothing to change.`
				: "No Musterward hooks are installed, so there is nothing to take out.",
		);
		return 0;
	}
	ui.done("find", tools.map(toolName).join(", "));
	ui.start("list");
	const plans = tools.map((t) => ({
		tool: t,
		changes:
			verb === "install"
				? planInstall(d.home, t, undefined, folders[t])
				: planRemove(d.home, t),
	}));
	// remove also takes out the agent note, which has its own yes to go in.
	const all = [
		...plans.flatMap((p) => p.changes),
		...(verb === "remove"
			? plans.flatMap((p) => planNoteRemove(d.home, p.tool))
			: []),
	];
	if (all.length === 0) {
		ui.done("list", "nothing to change");
		skipRest(
			ui,
			steps.slice(2).map((s) => s.id),
			"nothing to change",
		);
		d.err(
			verb === "install"
				? "The hooks are already on. Nothing to change."
				: "Nothing to take out.",
		);
		if (verb === "install")
			for (const f of tools.flatMap((t) => awayFiles(d.home, t)))
				d.err(awayWords(f));
		if (verb === "install") await offerAgentNote(d, tools);
		return 0;
	}
	d.err(
		verb === "install"
			? "These changes turn on live updates and the pause check:"
			: "These changes take Musterward's hooks out again:",
	);
	listChanges(d, all);
	d.err("A copy of each file is kept in ~/.musterward/backups first.");
	ui.done("list", `${all.length} ${all.length === 1 ? "change" : "changes"}`);
	ui.start("answer", "Waiting for your answer");
	ui.next("Decide whether to make these changes");
	const ok = await agreed(d, yes, {
		title,
		lines: all.map((c) => `${c.file}: ${c.text}`),
		question: "Make these changes?",
		default: false,
	});
	ui.next(null);
	if (!ok) {
		ui.fail("answer", "not allowed");
		skipRest(
			ui,
			steps.slice(3).map((s) => s.id),
			"nothing was changed",
		);
		return 1;
	}
	ui.done("answer", yes ? "allowed with --yes" : "yes");
	act.echo = echoTo(d);
	if (verb === "install") {
		const r = await installHooks(
			d,
			plans.map((p) => p.tool),
			folders,
		);
		d.err(r.ok ? `${r.message} Undo with: mw-push hooks remove` : r.message);
		if (r.ok)
			await offerAgentNote(
				d,
				plans.map((p) => p.tool),
			);
		await tell(d);
		return r.ok ? 0 : 1;
	}
	ui.start("change");
	const each = plans.map((p) => {
		const r = removeEach(hd, p.tool);
		removeNote(hd, p.tool);
		return { tool: p.tool, ...r };
	});
	// Musterward must ask again before putting them back.
	forgetApprovals(d.home, "hooks_install");
	forgetSyncConsent(d.home);
	for (const f of each.flatMap((e) => e.away)) d.err(awayWords(f));
	const still = each.flatMap((e) =>
		e.skipped.map(
			(f) =>
				`${toolName(e.tool)} (${f.file}) still has Musterward's hooks: ${f.why}.`,
		),
	);
	if (still.length > 0) {
		ui.fail("change", "some are still in");
		d.err(`${still.join(" ")} Fix it, then run this again.`);
		await tell(d);
		return 1;
	}
	ui.done("change");
	d.err(
		each.some((e) => e.away.length > 0)
			? "The hooks are out of the rest; your other settings are as they were."
			: "Done. The hooks are out; your other settings are as they were.",
	);
	await tell(d);
	return 0;
}

/** The last step of each command: the report, so the portal shows it. */
async function tell(d: Deps): Promise<void> {
	if (notConnected(d)) return;
	const ui = uiOf(d);
	ui.start("tell", "Telling Musterward how this computer is set up");
	const r = await sendReport(d);
	if (r === "not_connected") ui.skip("tell", "not connected");
	else if (r.result === "ok") ui.done("tell");
	else ui.fail("tell", "not reached; it is told next time");
}

/**
 * Offers the agent note (agent-note.ts) for each tool that lacks it. It is
 * its own question, asked only in a terminal: --yes, which agrees to the
 * hooks, never adds it.
 */
async function offerAgentNote(d: Deps, tools: Tool[]): Promise<void> {
	const wanted = tools.flatMap((t) =>
		planNote(d.home, t).map((change) => ({ tool: t, change })),
	);
	if (wanted.length === 0) return;
	const ui = uiOf(d);
	d.err(
		"The hooks say when a session starts, works and ends. A short note in your coding tools' instructions also asks agents to send their progress at milestones (mw-push send --stage --status --note):",
	);
	listChanges(
		d,
		wanted.map((w) => w.change),
	);
	if (!ui.interactive) {
		d.err(
			"Not added: run mw-push hooks install in a terminal to be asked about it.",
		);
		return;
	}
	const a = await ui.ask({
		title: "Tell agents to send their progress",
		lines: [
			...wanted.map((w) => `${w.change.file}: ${w.change.text}`),
			"A copy of each file is kept in ~/.musterward/backups first.",
		],
		question: "Add this note?",
		default: false,
	});
	if (a !== true) {
		d.err("The note was not added. Your instructions files are as they were.");
		return;
	}
	const hd = { home: d.home, activity: activityOf(d), now: d.now };
	for (const t of tools) addNote(hd, t);
	d.err(
		"Added the note. mw-push hooks remove takes it out again with the hooks.",
	);
}

/**
 * A yes from the terminal, or --yes. Says plainly when nothing was done,
 * and why: a no, or nobody at a terminal to answer.
 */
async function agreed(d: Deps, yes: boolean, q: Question): Promise<boolean> {
	if (yes) return true;
	const a = await uiOf(d).ask(q);
	if (a !== true)
		d.err(
			a === null
				? "Nothing was changed. Run it in a terminal to answer, or add --yes."
				: "Nothing was changed.",
		);
	return a === true;
}

/** What `service install` will change, for the list shown first. */
function servicePlan(d: Deps): string[] {
	return [
		`${plistPath(d.home).replace(d.home, "~")}: add the background helper, which macOS starts when you log in`,
		"It sends your status updates, this computer's report and its activity to Musterward every minute, keeps your chosen work file in sync, and picks up steps you start in Musterward",
	];
}

export async function cmdService(argv: string[], d: Deps): Promise<number> {
	const [verb, ...rest] = argv;
	const usage = (p?: string) => {
		if (p) d.err(p);
		d.err(
			"Usage: mw-push service install [--board <file>] [--yes] | mw-push service remove",
		);
		return 2;
	};
	if (verb !== "install" && verb !== "remove") return usage();
	let board: string | undefined;
	let yes = false;
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === "--yes") yes = true;
		else if (rest[i] === "--board" && verb === "install" && rest[i + 1]) {
			board = resolve(d.cwd?.() ?? process.cwd(), rest[++i] as string);
		} else return usage("Unknown option");
	}
	const ui = uiOf(d);
	const asks = verb === "install" && d.platform === "darwin";
	ui.plan(
		verb === "install"
			? "Keep the helper running in the background"
			: "Stop the background helper",
		[
			...(asks
				? [
						{ id: "list", label: "List exactly what will change" },
						{ id: "answer", label: "Your answer" },
					]
				: []),
			{
				id: "change",
				label:
					verb === "install"
						? "Add the background helper and start it"
						: "Stop the background helper and remove it",
			},
			{ id: "tell", label: "Tell Musterward" },
		],
	);
	if (asks) {
		ui.start("list");
		d.err("This change keeps the helper running in the background:");
		for (const l of servicePlan(d)) d.err(`  ${l}`);
		ui.done("list");
		ui.start("answer", "Waiting for your answer");
		ui.next("Decide whether to keep the helper running in the background");
		const ok = await agreed(d, yes, {
			title: "Keep the helper running in the background",
			lines: servicePlan(d),
			question: "Make this change?",
			default: false,
		});
		ui.next(null);
		if (!ok) {
			ui.fail("answer", "not allowed");
			skipRest(ui, ["change", "tell"], "nothing was changed");
			return 1;
		}
		ui.done("answer", yes ? "allowed with --yes" : "yes");
	}
	activityOf(d).echo = echoTo(d);
	ui.start("change");
	const r =
		verb === "install"
			? await installService(serviceDeps(d))
			: await removeService(serviceDeps(d));
	if (r.ok && board)
		writeConfig(d.home, { board_file: board, board_sync: true });
	// Musterward must ask again before putting it back.
	if (r.ok && verb === "remove") {
		forgetApprovals(d.home, "service_install");
		forgetSyncConsent(d.home);
	}
	if (r.ok) ui.done("change");
	else ui.fail("change", "see the message below");
	d.err(r.message);
	await tell(d);
	return r.ok ? 0 : 1;
}

/** Runs the portal's requests on this computer. */
export function stepRunner(
	d: Deps,
	importBoard: (file: string) => Promise<number>,
): StepRunner {
	const act = activityOf(d);
	const config = () => readConfig(d.home);
	// Only the file chosen on this computer; the portal never names one.
	// Looked for only where the person let the helper look.
	const roots = () =>
		(config().project_roots ?? []).filter((r) => existsSync(r));
	const tilde = (p: string) => p.replace(d.home, "~");
	return {
		tools: (r) =>
			r.kind === "hooks_install" ? detectTools({ ...d, activity: act }) : [],
		async plan(r, found) {
			if (r.kind === "hooks_install") {
				const tools = found.filter(isCodingTool);
				if (tools.length === 0)
					return `None of ${TOOLS_IN_WORDS} is on this computer, so there is nothing to turn on.`;
				// Hooks the person took out by hand are not put back from here: a yes
				// given earlier may stand for this request.
				const portalPlan = (t: Tool) =>
					planInstall(d.home, t, undefined, [], false);
				const changes = tools.flatMap(portalPlan);
				if (changes.length === 0) return ["The hooks are already on."];
				// The first line may be all a dialog shows, so it names every file.
				const files = (t: Tool) =>
					[...new Set(portalPlan(t).map((c) => c.file))].join(", ");
				return [
					`Add hooks to ${tools
						.filter((t) => files(t) !== "")
						.map((t) => `${toolName(t)} (${files(t)})`)
						.join(", ")}`,
					...changes.map((c) => `${c.file}: ${c.text}`),
				];
			}
			if (r.kind === "service_install") {
				if (d.platform !== "darwin")
					return "Keeping the helper running in the background works on macOS for now.";
				return servicePlan(d);
			}
			if (r.kind === "board_sync_stop") {
				const c = config();
				return c.board_sync && c.board_file
					? [
							`Stop bringing in ${tilde(c.board_file)} when it changes. What was brought in stays in Musterward.`,
						]
					: ["Nothing is being kept in sync."];
			}
			const file = config().board_file;
			if (readableFile(file))
				return [
					`Send the history in ${tilde(file)} to Musterward, one update at a time`,
					"Then keep it in sync: new entries are sent whenever the file changes (Stop syncing is on this computer's page in Musterward)",
					"Nothing else in the file is read; secret-looking text is never sent",
				];
			const where = roots();
			if (where.length === 0 && d.platform !== "darwin" && !uiOf(d).interactive)
				return `No work file has been chosen on this computer yet. ${WORK_FILE_WORDS} On the computer, run: mw-push import`;
			return [
				WORK_FILE_WORDS,
				where.length > 0
					? `Look for it in ${where.map(tilde).join(", ")}: only JSON files named like a board are opened, to check their shape`
					: "Let you choose it yourself",
				"Show you what it finds, so you choose the file; nothing is sent before you do",
				"Then send its history to Musterward and keep it in sync whenever it changes",
			];
		},
		async run(r, tools) {
			if (r.kind === "hooks_install")
				return installHooks(d, tools.filter(isCodingTool), {}, false);
			if (r.kind === "service_install") {
				const s = await installService(serviceDeps(d));
				return { ok: s.ok, message: s.message };
			}
			if (r.kind === "board_sync_stop") {
				const was = stopSync(d);
				return {
					ok: true,
					message: was
						? "Stopped keeping the work file in sync. What was brought in stays."
						: "Nothing was being kept in sync.",
				};
			}
			let file = config().board_file;
			if (!readableFile(file)) {
				const picked = await pickWorkFile(
					{
						home: d.home,
						platform: d.platform,
						activity: act,
						ui: uiOf(d),
						err: d.err,
						...(d.run ? { run: d.run } : {}),
					},
					roots(),
					{ terminal: uiOf(d).interactive },
				);
				if (!picked)
					return {
						ok: false,
						message:
							"No work file was chosen on this computer, so nothing was brought in.",
					};
				file = picked;
				act.record("file", "Chose the work file to bring in and keep in sync", {
					file: tilde(file),
					change: "remembered in ~/.musterward/config.json",
				});
			}
			writeConfig(d.home, { board_file: file, board_sync: true });
			const code = await importBoard(file);
			return code === 0
				? {
						ok: true,
						message:
							"Past work was brought in, and the file is kept in sync from now on.",
					}
				: {
						ok: false,
						message:
							"Some of the past work could not be brought in. It will be tried again.",
					};
		},
	};
}

/**
 * Forgets what the person allowed for bringing in past work:
 * the yes for it and the folders the helper may look in. The next request
 * from Musterward asks the person at the computer again.
 */
export function forgetSyncConsent(home: string): void {
	forgetApprovals(home, "history_import");
	clearConfig(home, ["project_roots"]);
}

/**
 * Stops keeping the work file in sync, every way it was kept:
 * the background helper reads this before each pass, and a running
 * `import --watch` stops watching. Returns whether it was on.
 */
export function stopSync(d: Deps): boolean {
	const was = readConfig(d.home).board_sync === true;
	writeConfig(d.home, {
		board_sync: false,
		sync_stopped_at: new Date(d.now()).toISOString(),
	});
	forgetSyncConsent(d.home);
	activityOf(d).record("file", "Stopped keeping the work file in sync", {
		file: "~/.musterward/config.json",
		change:
			"the work file is no longer brought in when it changes; the folders the helper may look in are forgotten",
	});
	return was;
}

/** mw-push sync stop: the local Stop syncing. */
async function cmdSyncStop(d: Deps): Promise<number> {
	const ui = uiOf(d);
	ui.plan("Stop syncing the work file", [
		{ id: "stop", label: "Stop keeping the work file in sync" },
		{ id: "tell", label: "Tell Musterward" },
	]);
	activityOf(d).echo = echoTo(d);
	ui.start("stop");
	const was = stopSync(d);
	ui.done("stop", was ? undefined : "nothing was being kept in sync");
	d.err(
		was
			? "Stopped. The work file is no longer brought in when it changes; what was brought in stays in Musterward."
			: "Nothing was being kept in sync.",
	);
	await tell(d);
	return 0;
}

/**
 * mw-push sync [--watch] [--board <file>]: sends what is waiting (kept
 * updates, the report and the activity log), takes the steps Musterward's
 * portal asked for (asking the person at the computer first), and, with
 * --board, brings in the board file when it changed. With --watch it
 * repeats every minute until stopped; this is what the background helper
 * runs. Not connected, it says so and stops cleanly (exit 0, so macOS does
 * not restart it).
 */
export async function cmdSync(
	argv: string[],
	d: Deps,
	flush: () => Promise<number>,
	importBoard: (file: string) => Promise<number>,
): Promise<number> {
	if (argv[0] === "stop") {
		if (argv.length > 1) {
			d.err("Usage: mw-push sync stop");
			return 2;
		}
		return cmdSyncStop(d);
	}
	let watch = false;
	let board: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--watch") watch = true;
		else if (argv[i] === "--board" && argv[i + 1])
			board = resolve(d.cwd?.() ?? process.cwd(), argv[++i] as string);
		else {
			d.err(
				"Usage: mw-push sync [--watch] [--board <file>] | mw-push sync stop",
			);
			return 2;
		}
	}
	// A background helper installed before (with --board in its arguments):
	// the file moves into the config once, unless syncing was stopped, and
	// from then on only the config decides.
	if (board) {
		const c = readConfig(d.home);
		if (!c.board_file && c.board_sync !== false)
			writeConfig(d.home, { board_file: board, board_sync: true });
	}
	let stop = false;
	const unsubscribe = watch
		? (d.onStop?.(() => {
				stop = true;
			}) ?? (() => {}))
		: () => {};
	let stamp: string | null = null;
	const seen = new Set<string>();
	const runner = stepRunner(d, importBoard);
	const startVersion = (d.version ?? helperVersion)();
	// The work file chosen on this computer, while it is kept in sync: read
	// each time, so Stop syncing (here or in Musterward) takes effect at once.
	const boardNow = () => {
		const c = readConfig(d.home);
		return c.board_sync ? c.board_file : undefined;
	};
	// Steps on screen for a person at a terminal; the background helper's
	// log (plain, every minute) is left as it was.
	const ui = uiOf(d);
	const shown = !watch || ui.mode === "dashboard";
	if (shown)
		ui.plan(
			watch ? "Keep in step with Musterward" : "Catch up with Musterward",
			[
				{ id: "board", label: "Bring in your work file, if it changed" },
				{ id: "flush", label: "Send updates kept while offline" },
				{ id: "tell", label: "Tell Musterward how this computer is set up" },
			],
		);
	try {
		do {
			if (shown) ui.start("board");
			const file = boardNow();
			let brought = false;
			if (file && existsSync(file)) {
				const s = statSync(file);
				const now = `${file}:${s.mtimeMs}:${s.size}`;
				if (now !== stamp) {
					stamp = now;
					brought = true;
					await importBoard(file);
				}
			}
			if (shown) {
				if (brought) ui.done("board");
				else ui.skip("board", file ? "not changed" : "none kept in sync");
				ui.start("flush");
			}
			await flush();
			if (shown) {
				ui.done("flush");
				ui.start("tell");
			}
			const r = await sendReport(d);
			if (shown && r !== "not_connected")
				if (r.result === "ok") ui.done("tell");
				else ui.fail("tell", "not reached; tried again next time");
			if (r === "not_connected") {
				d.err(
					savedElsewhere(d) ??
						"This computer is not connected. Run mw-push connect <CODE> first.",
				);
				return 0;
			}
			if (r.result === "disconnected") return 0;
			if (r.requests.length > 0) {
				const updates = await handleRequests(
					{
						home: d.home,
						platform: d.platform,
						activity: activityOf(d),
						...(d.confirm ? { confirm: d.confirm } : {}),
						err: d.err,
						...(d.run ? { run: d.run } : {}),
						ui: uiOf(d),
					},
					r.requests,
					runner,
					seen,
				);
				if (updates.length > 0) await sendReport(d, {}, updates);
			}
			if (!watch) break;
			// Updated underneath: stop with an error code, so macOS
			// starts the background helper again, now running the new version.
			const nowVersion = (d.version ?? helperVersion)();
			if (nowVersion !== startVersion && nowVersion !== "unknown") {
				activityOf(d).record(
					"state",
					"The helper was updated; the background helper starts again with the new version",
					{ from: startVersion, to: nowVersion },
				);
				return 1;
			}
			if (shown) {
				ui.now(
					"Waiting a minute before the next check · Ctrl-C closes this window · mw-push sync stop stops syncing the work file",
				);
				ui.next(null);
			}
			await d.sleep(SYNC_EVERY_MS);
		} while (!stop);
	} finally {
		unsubscribe();
	}
	return 0;
}

export async function cmdActivity(argv: string[], d: Deps): Promise<number> {
	let limit = 50;
	let json = false;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--json") json = true;
		else if (argv[i] === "--limit" && /^\d{1,5}$/.test(argv[i + 1] ?? ""))
			limit = Number(argv[++i]);
		else {
			d.err("Usage: mw-push activity [--limit <n>] [--json]");
			return 2;
		}
	}
	const entries = activityOf(d).recent(limit);
	if (entries.length === 0) {
		d.out("Nothing yet.");
		return 0;
	}
	for (const e of entries) {
		if (json) {
			d.out(JSON.stringify(e));
			continue;
		}
		d.out(
			safeText(
				`${e.at}  ${e.summary}${e.local ? "  (this computer only)" : ""}`,
			),
		);
		const shown = showDetail(e);
		if (shown) d.out(`    ${safeText(shown)}`);
	}
	d.out(`Full log: ${join("~", ".musterward", "activity.log")}`);
	return 0;
}

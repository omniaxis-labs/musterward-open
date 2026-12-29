import type { KeyObject } from "node:crypto";
import { homedir } from "node:os";
import { Activity } from "./activity.ts";
import { parseArgs } from "./args.ts";
// The owner's questions: mw-push ask and answers, and check's part.
import {
	ANSWERS_USAGE,
	ASK_USAGE,
	answersForCheck,
	cmdAnswers,
	cmdAsk,
} from "./ask.ts";
import { OBJECTIVE_KEY, objectiveRequest, sayObjective } from "./briefs.ts";
import { runCheck } from "./check.ts";
import {
	cmdActivity,
	cmdConnect,
	cmdHooks,
	cmdService,
	cmdSync,
	sendReport,
	startUi,
	stopSync,
	uiOf,
} from "./commands.ts";
import {
	branchSlug,
	GIT_TIMEOUT_MS,
	gitBranch,
	isSetting,
	KEY_ID,
	readConfig,
	SETTINGS,
	writeConfig,
	writeConfigValue,
} from "./config.ts";
import { helperVersion } from "./connect.ts";
import {
	type Delivery,
	deliver,
	FLUSH_POLICY,
	type Policy,
	SEND_POLICY,
	SESSION_POLICY,
} from "./deliver.ts";
import { boundFor, ingestOrigin, keyProblemElsewhere } from "./destination.ts";
import {
	checkEvent,
	findSecretField,
	MAX_BODY_BYTES,
	type MwEvent,
	parseCodex,
	STAGES,
	STATUSES,
} from "./event.ts";
import { runImport } from "./import.ts";
import { normaliseRepository } from "./intake/repository.ts";
import {
	initKey,
	type KeyStore,
	keyProblem,
	type LoadResult,
	loadKey,
	type SecurityRunner,
	securityRunner,
	validLabel,
} from "./keys.ts";
import {
	cmdBoard,
	cmdLocal,
	keepLocally,
	localMode,
	notConnected,
	tidyJournal,
} from "./local.ts";
import { type CallRecord, logCall } from "./log.ts";
import { cmdMerges, TRAIN_USAGE, trainWorkstream } from "./merges.ts";
import { type ProcessRunner, runProcess } from "./proc.ts";
import { noteQuestionSent } from "./questions.ts";
import { repositoryOption } from "./repository-option.ts";
import { serviceOn } from "./service.ts";
import {
	branchTitle,
	claimMoment,
	isMainBranch,
	MOMENTS,
	type Moment,
	noteSent,
	parseHookInput,
	worthSending,
} from "./session.ts";
import { formatRequest, ingestUrl, signRequest, uuidv7 } from "./sign.ts";
import {
	acquireLock,
	listSpool,
	prune,
	rejectedDir,
	removeSpooled,
	type Spooled,
	sendable,
	setAside,
	writeSpool,
} from "./spool.ts";
import { answersWithJson, CODING_TOOLS, isCodingTool } from "./tools.ts";
import {
	type KeyInput,
	safeLines,
	safeText,
	TerminalUi,
	terminalKeys,
	terminalLine,
	type Ui,
	uiMode,
	unicodeOk,
} from "./ui.ts";
import { pickWorkFile, WORK_FILE_WORDS } from "./workfile.ts";

/**
 * mw-push: sends signed status events to the Musterward ingest endpoint.
 *
 * It reads no project files (only a board file named to import --file).
 * It starts only these programs, each without a shell: the macOS `security`
 * tool for the Keychain, git (`rev-parse` for the default workstream,
 * `remote get-url origin` for the repository), and, while connecting or
 * setting up the background helper, `scutil` or `hostname`, `sw_vers` and
 * `launchctl`; each one is recorded in the activity log (activity.ts). It
 * sends only to MW_INGEST_ORIGIN, or the origin `connect` saved, and never
 * updates itself. Standard output carries only what was asked for (a public key, a
 * dry run, the spool list, an owner's answer from ask, answers or check),
 * because coding-tool hooks can pass a hook's output to the model;
 * everything else goes to standard error.
 */

export type Deps = {
	home: string;
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	fetch: typeof globalThis.fetch;
	timeout: (ms: number) => AbortSignal;
	/** Both print what they are given with its control characters made harmless. */
	out: (line: string) => void;
	err: (line: string) => void;
	/** Whether what `out` was given has left the program; absent in tests. */
	flushed?: () => Promise<boolean>;
	/**
	 * Prints a line with this program's own colours, set by main. The caller
	 * has cleaned what the line says.
	 */
	styled?: (line: string) => void;
	runSecurity: SecurityRunner;
	/**
	 * The git branch of `cwd` (else the current folder), or null; used when
	 * no workstream is given.
	 */
	gitBranch: (cwd?: string) => Promise<string | null>;
	pid: number;
	/**
	 * Calls `stop` on Ctrl-C or a termination signal (import --watch);
	 * returns a function that stops listening.
	 */
	onStop?: (stop: () => void) => () => void;
	/** The activity log: what the helper did, for the person to read. */
	activity?: Activity;
	/** Starts a local command without a shell (facts, launchctl). */
	run?: ProcessRunner;
	/** The current folder. */
	cwd?: () => string;
	/**
	 * Asks a yes-or-no question in the terminal; absent when there is none.
	 * Enter alone gives `default` (no, unless said).
	 */
	confirm?: (question: string, o?: { default?: boolean }) => Promise<boolean>;
	/** A line typed in the terminal; absent when there is none. */
	readLine?: (prompt: string) => Promise<string | null>;
	/** What the person sees while a command works (ui.ts); set by main. */
	ui?: Ui;
	/**
	 * The dashboard for this terminal, or null for plain lines (not a
	 * terminal, TERM=dumb, NO_COLOR, CI, --plain).
	 */
	openUi?: (plain: boolean) => Ui | null;
	/** The user id, for the LaunchAgent's launchctl domain. */
	uid?: number;
	/** The normalised git remote of `cwd` (else the current folder), or null. */
	gitRemote?: (cwd?: string) => Promise<string | null>;
	/**
	 * What a coding tool gave the hook on standard input, or null when there
	 * is none (a terminal, or nothing within a moment).
	 */
	hookInput?: () => Promise<string | null>;
	/** The installed helper's version, read afresh. */
	version?: () => string;
	/** The terminal's width, or null when the output is not a terminal. */
	columns?: () => number | null;
	/** The time zone times are shown in; the computer's own unless given. */
	timeZone?: string;
	/** Usage lines for commands another entry point adds. */
	extraUsage?: string;
};

/** `git remote get-url origin` in `cwd`, normalised; null outside a repository. */
async function remoteOf(
	cwd: string,
	run: ProcessRunner = runProcess,
): Promise<string | null> {
	const r = await run("git", ["remote", "get-url", "origin"], {
		cwd,
		timeoutMs: GIT_TIMEOUT_MS,
	});
	return r.code === 0 ? normaliseRepository(r.stdout.trim()) : null;
}

/** At most this much hook input is read, within this long. */
const HOOK_INPUT_BYTES = 64 * 1024;
const HOOK_INPUT_MS = 250;

/**
 * Standard input as a coding tool's hook gives it: nothing from a terminal,
 * and never more than 64 KB or a quarter of a second, so a hook is never
 * held up waiting for input that does not come.
 */
function readHookInput(): Promise<string | null> {
	const input = process.stdin;
	if (input.isTTY) return Promise.resolve(null);
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let size = 0;
		const finish = (text: string | null) => {
			clearTimeout(timer);
			input.off("data", onData);
			input.off("end", onEnd);
			input.off("error", onEnd);
			// A later error on standard input is not this command's concern.
			input.on("error", () => {});
			input.pause();
			input.unref?.();
			resolve(text);
		};
		const onData = (c: Buffer) => {
			size += c.length;
			if (size > HOOK_INPUT_BYTES) return finish(null);
			chunks.push(c);
		};
		const onEnd = () =>
			finish(chunks.length ? Buffer.concat(chunks).toString("utf8") : null);
		const timer = setTimeout(onEnd, HOOK_INPUT_MS);
		input.on("data", onData);
		input.once("end", onEnd);
		input.once("error", onEnd);
	});
}

/**
 * A yes from the terminal (standard input, else /dev/tty, as under
 * `curl | sh`); none when there is no terminal. Enter alone gives the
 * default; anything else but y or yes is a no.
 */
function terminalConfirm(
	readLine: ((p: string) => Promise<string | null>) | undefined,
): Deps["confirm"] {
	if (!readLine) return undefined;
	return async (question, o) => {
		// As the dashboard does: an answer that is not y or n is asked again
		// so "yse" never quietly means no.
		for (;;) {
			const typed = (await readLine(question))?.trim();
			if (typed === undefined) return false;
			if (typed === "") return o?.default ?? false;
			if (/^y(es)?$/i.test(typed)) return true;
			if (/^no?$/i.test(typed)) return false;
			process.stderr.write("Type y or n, then press Enter.\n");
		}
	};
}

/**
 * The dashboard on standard error when this is a real terminal; the
 * terminal is put back on exit, Ctrl-C and termination.
 */
function terminalUi(plain: boolean): Ui | null {
	const err = process.stderr;
	const mode = uiMode({
		env: process.env,
		stdoutTty: process.stdout.isTTY === true,
		stderrTty: err.isTTY === true,
		plain,
		columns: err.columns ?? 0,
		rows: err.rows ?? 0,
	});
	if (mode === "plain") return null;
	const keys: KeyInput | null = terminalKeys();
	const ui = new TerminalUi({
		out: err,
		input: keys,
		unicode: unicodeOk(process.env),
		color: true,
	});
	const stop = (signal: NodeJS.Signals) => () => {
		ui.close([
			"Stopped. Nothing more was changed.",
			"If the window looks wrong, type reset and press Enter.",
		]);
		// Another listener (import --watch) finishes the command itself.
		if (process.listenerCount(signal) === 0) process.exit(130);
	};
	process.once("SIGINT", stop("SIGINT"));
	process.once("SIGTERM", stop("SIGTERM"));
	process.once("exit", () => ui.close());
	// Ctrl-Z: the terminal is put back before the process stops, and the
	// dashboard drawn again when it carries on.
	process.on("SIGTSTP", () => {
		ui.suspend();
		process.kill(process.pid, "SIGSTOP");
	});
	process.on("SIGCONT", () => ui.resume());
	return ui;
}

function defaultDeps(): Deps {
	const readLine = terminalLine((s) => process.stderr.write(safeLines(s)));
	const confirm = terminalConfirm(readLine);
	return {
		home: homedir(),
		env: process.env,
		platform: process.platform,
		now: () => Date.now(),
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		fetch: globalThis.fetch,
		timeout: (ms) => AbortSignal.timeout(ms),
		out: (line) => process.stdout.write(`${line}\n`),
		err: (line) => process.stderr.write(`${line}\n`),
		flushed: () =>
			new Promise((done) => process.stdout.write("", (e) => done(!e))),
		runSecurity: securityRunner(),
		gitBranch: (cwd) => gitBranch(cwd ?? process.cwd()),
		pid: process.pid,
		run: runProcess,
		cwd: () => process.cwd(),
		uid: process.getuid?.() ?? 0,
		gitRemote: (cwd) => remoteOf(cwd ?? process.cwd()),
		hookInput: readHookInput,
		...(confirm ? { confirm } : {}),
		...(readLine ? { readLine } : {}),
		openUi: terminalUi,
		columns: () => (process.stdout.isTTY ? process.stdout.columns || 80 : null),
		onStop: (stop) => {
			process.on("SIGINT", stop);
			process.on("SIGTERM", stop);
			return () => {
				process.off("SIGINT", stop);
				process.off("SIGTERM", stop);
			};
		},
	};
}

const USAGE = `Usage:
  mw-push board [--repo <name>] [--all] [--json] [--plain]
  mw-push local [on|off|clear [--yes]]
  mw-push connect <CODE> [--projects <folder>]... [--store keychain|file]
  mw-push hooks install [--tool claude-code|codex|grok-build|antigravity]
                        [--folder <settings folder>]... [--yes]
  mw-push hooks remove [--tool <tool>] [--yes]
  mw-push service install [--board <file>] | mw-push service remove
  mw-push sync [--watch] [--board <file>]
  mw-push activity [--limit <n>] [--json]
  mw-push init [--label <name>] [--store keychain|file]
  mw-push config set key-id <id>
  mw-push config set label <name>
  mw-push config set questions musterward|local
  mw-push send [--key-id <id>] [--label <name>] [--workstream <slug>]
               [--stage <stage>] [--status <status>] [--title <text>] [--note <text>]
               [--objective <name>]
               [--heartbeat] [--tool <tool>] [--session <label>] [--codex <json>]
               [--repository <remote>] [--dry-run]
  mw-push spool [--flush]
  mw-push import --file <board.json> [--key-id <id>] [--label <name>]
                 [--workstream-prefix <prefix>] [--repository <remote>] [--watch]
  mw-push check [--workstream <slug>] [--key-id <id>] [--label <name>]
  mw-push session start|turn|end [--tool claude-code|codex|grok-build|antigravity] [--dry-run]
  mw-push ask --question <text> --background <text> --if-left <text>
              --if-fixed <text> [--negative <text>]
              --option "Label=Description" (exactly 3) --recommend <n|label>
              [--safe <n|label>] [--blocking] [--wait 9m] [--expires 8h] [--json]
  mw-push ask --reply <question or request id> --context <text>
  mw-push answers [--question <id>] [--wait 9m] [--hook claude-code|codex] [--json]
  mw-push train register --train <name> --head <commit> --pr <number>
                         [--repository <remote>] [--tool gate|cli] [--dry-run]
  mw-push merges [--unrecorded | --before-cutover] [--json]

Without an account, updates stay on this computer and board shows them; no
request is made. local turns that off or on, and clears what is kept.
connect links this computer to Musterward with the code its portal shows.
MW_INGEST_ORIGIN (else the place connect saved) names the one place events
are sent. send, check and import name the repository of the current folder
(its origin remote), so Musterward files each update under the right
product. mw-push activity shows everything the helper did.
send finds each value in its option, then the environment, then the config:
  key id      --key-id, MW_KEY_ID, config key-id
  key label   --label, MW_KEY_LABEL, config label, else "default"
  workstream  --workstream, MW_WORKSTREAM, else the current git branch as a slug
--objective is for a workspace that has briefs on: it says which objective the
work serves, by the name the brief gives it; a person's own choice stands.
--codex sends the session's status for agent-turn-complete and ignores other types.
session is what the coding-tool hooks run: the branch's status, at most
every 10 minutes per branch, never on main or master. From a Claude Code
hook it reads the session id and folder the hook is given on standard input.
connect, hooks, service, import and sync show their steps at the top of
the terminal; add --plain for plain lines (also NO_COLOR, TERM=dumb, CI).
import sends a local board's history; --watch keeps sending new entries.
check exits 0 to run and 2 to pause, by the owner's priority order.
ask puts a question to the owner on Musterward and waits for the answer;
ask and answers exit 0 with the answer on standard output, 3 while it is not
answered yet, 4 when none will come (expired or withdrawn), 5 when the owner
asks for more context first (the request is on standard output; reply with
ask --reply <id> --context <text>), 1 on a problem.
train register and merges are for a workspace that has merge watching on.
train register records a set of changes merged together through one pull
request; merges lists merges to a watched default branch that nothing on
record explains, or with --before-cutover those from before watching began.`;

/** What `send` takes, short enough for an agent to get right the first time. */
const SEND_USAGE = `Usage: mw-push send --stage <stage> --status <status> [--note <text>] [--title <text>]
                    [--objective <name>] [--workstream <slug>] [--repository <remote>] [--dry-run]
       mw-push send --objective <name>
       mw-push send --heartbeat [--tool <tool>] [--session <label>]

An update always has both a stage and a status; the words go in --note.
  stage      ${STAGES.join(", ")}
  status     ${STATUSES.join(", ")}
  objective  the name in square brackets in the brief, by itself or with an update

mw-push send --stage testing --status on_track --note "The first version works; its tests pass"

mw-push --help lists the other commands and options.`;

const HELP = new Set(["--help", "-h"]);

const CHECK_USAGE =
	"Usage: mw-push check [--workstream <slug>] [--key-id <id>] [--label <name>]";
const WORKSTREAM_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

const DEFAULT_LABEL = "default";
const CODEX_SENDS = "agent-turn-complete";

function isoSeconds(ms: number): string {
	return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

const REFUSALS: Record<number, string> = {
	401: "the key is unknown, revoked or expired, or this computer's clock is more than 5 minutes off",
	403: "the key's organisation or product is closed",
	413: "the event is too large",
	415: "the request was not JSON",
	422: "the event was not valid, held secret-shaped text, or reused an event id",
};

/** What Musterward's own reason for a refusal means. */
const REASONS: Record<string, string> = {
	title_required: "a new workstream needs a title: add --title",
	event_id_conflict: "this event id was already used for a different event",
	event_id_mismatch: "the event id in the request and the event differ",
	invalid_event: "the event was not valid",
	invalid_json: "the request was not valid JSON",
	unreadable_body: "the request could not be read",
	secret_refused: "it held text that looks like a secret",
	auto_workstream_limit:
		"this workspace has as many open workstreams made from coding sessions as it can hold; deliver or move some, and new branches show up again",
	too_large: "the event is too large",
	unauthorised:
		"the key is unknown, revoked or expired, or this computer's clock is more than 5 minutes off",
	forbidden: "the key's organisation or product is closed",
};

function refusalText(status: number | undefined, reason?: string): string {
	if (status !== undefined && status >= 300 && status < 400)
		return `Musterward answered with a redirect (${status}), which this client never follows. Check MW_INGEST_ORIGIN.`;
	const why =
		(reason ? REASONS[reason] : undefined) ??
		(status === undefined ? undefined : REFUSALS[status]);
	return `Musterward refused the event (${status ?? "no status"}${why ? `: ${why}` : ""}).`;
}

/**
 * The repository an update is about: --repository (normalised), else the
 * current folder's origin remote; null when neither is known, false when
 * the option is not a remote.
 */
async function repositoryFor(
	d: Deps,
	given: string | undefined,
	cwd?: string,
): Promise<string | null | false> {
	if (given !== undefined) return repositoryOption(given) ?? false;
	try {
		return (await d.gitRemote?.(cwd)) ?? null;
	} catch {
		return null;
	}
}

/**
 * Tells Musterward how far a history import has got, at most every 10
 * updates or 5 seconds, so the portal can show "182 of 401 updates sent".
 */
function importProgress(
	d: Deps,
): (p: {
	state: "syncing" | "done" | "failed";
	sent: number;
	total: number;
}) => Promise<void> {
	let last = 0;
	let lastSent = -1;
	let started: string | null = null;
	return async (p) => {
		const now = d.now();
		started ??= new Date(now).toISOString();
		if (
			p.state === "syncing" &&
			lastSent >= 0 &&
			p.sent - lastSent < 10 &&
			now - last < 5_000
		)
			return;
		last = now;
		lastSent = p.sent;
		await sendReport(d, {
			sync: {
				state: p.state,
				sent: p.sent,
				total: p.total,
				started_at: started,
				...(p.state === "syncing"
					? {}
					: { finished_at: new Date(now).toISOString() }),
			},
		});
	};
}

async function cmdInit(argv: string[], d: Deps): Promise<number> {
	const p = parseArgs(argv, ["label", "store"], []);
	if (typeof p === "string") return usage(d, p);
	const store =
		p.values.get("store") ?? (d.platform === "darwin" ? "keychain" : "file");
	if (store !== "keychain" && store !== "file")
		return usage(d, "--store must be keychain or file");
	if (store === "keychain" && d.platform !== "darwin")
		return usage(d, "The Keychain is only on macOS; use --store file");
	const label = p.values.get("label") ?? DEFAULT_LABEL;
	const r = await initKey(d, label, store as KeyStore);
	if (!r.ok) {
		d.err(r.problem);
		return r.code;
	}
	d.err(
		r.store === "keychain"
			? `Saved the private key in the macOS Keychain (service musterward, account ${label}).`
			: `Saved the private key in ~/.musterward/keys/${label} (readable by you only).`,
	);
	d.err("Give this public key to your Musterward admin. It is not secret:");
	d.out(r.publicKeyB64);
	return 0;
}

/** The first value that is set: option, then environment, then config. */
function pick(...values: Array<string | undefined>): string | undefined {
	return values.find((v) => v !== undefined && v !== "");
}

async function cmdSend(argv: string[], d: Deps): Promise<number> {
	// The 10 s budget runs from here, so slow lookups count against it.
	const start = d.now();
	const p = parseArgs(
		argv,
		[
			"key-id",
			"label",
			"workstream",
			"stage",
			"status",
			"title",
			"note",
			"objective",
			"tool",
			"session",
			"codex",
			"repository",
		],
		["heartbeat", "dry-run"],
	);
	const problem = (text: string) => {
		d.err(text);
		d.err(SEND_USAGE);
		return 2;
	};
	if (typeof p === "string") return problem(p);
	const v = (k: string) => p.values.get(k);
	const config = readConfig(d.home);

	let to: Destination | null = null;
	if (!localMode(d, v("key-id"))) {
		const keyId = pick(v("key-id"), d.env.MW_KEY_ID, config.key_id);
		if (!keyId || !KEY_ID.test(keyId))
			return problem(
				"A key id is needed: pass --key-id, set MW_KEY_ID, or run mw-push config set key-id <id>",
			);
		const label =
			pick(v("label"), d.env.MW_KEY_LABEL, config.label) ?? DEFAULT_LABEL;
		if (!validLabel(label))
			return problem(
				"The key label must be the plain name given to mw-push init",
			);
		const url = ingestUrl(ingestOrigin(d));
		const elsewhere = keyProblemElsewhere(d, v);
		if (!url.ok || elsewhere) {
			d.err(url.ok ? (elsewhere as string) : url.problem);
			return 2;
		}
		to = { keyId, label, url: url.url };
	}

	let tool = v("tool") ?? "cli";
	let session = v("session") ?? "";
	const codexJson = v("codex");
	if (codexJson !== undefined) {
		if (v("tool") !== undefined || v("session") !== undefined)
			return problem(
				"--codex sets the tool and session; leave out --tool and --session",
			);
		const c = parseCodex(codexJson);
		if (!c.ok) return problem(c.problem);
		if (c.type !== CODEX_SENDS) {
			// Codex calls this for other moments too; they are not status.
			logCall(d.home, d.now(), {
				command: "send",
				outcome: "ignored",
				reason: "codex_type",
			});
			return 0;
		}
		tool = "codex";
		session = c.threadId;
	}
	const updateFields = ["stage", "status", "title", "note"].filter(
		(k) => v(k) !== undefined,
	);
	const heartbeat =
		p.flags.has("heartbeat") ||
		(codexJson !== undefined && updateFields.length === 0);
	if (heartbeat && updateFields.length > 0)
		return problem("A heartbeat carries no stage, status, title or note");
	const objective = v("objective");
	if (objective !== undefined) {
		if (heartbeat || codexJson !== undefined)
			return problem("--objective goes with neither --heartbeat nor --codex");
		if (!OBJECTIVE_KEY.test(objective))
			return problem(
				"--objective takes the name in square brackets in the brief, such as ten-customers",
			);
		if (!to)
			return problem(
				"--objective needs this computer connected to Musterward: briefs are written there",
			);
	}

	let workstream = pick(v("workstream"), d.env.MW_WORKSTREAM);
	let branch: string | null = null;
	if (workstream === undefined) {
		branch = await d.gitBranch();
		workstream =
			branch === null ? undefined : (branchSlug(branch) ?? undefined);
	}
	if (workstream === undefined)
		return problem(
			"No workstream: pass --workstream, set MW_WORKSTREAM, or run inside a git branch",
		);

	const repository = await repositoryFor(d, v("repository"));
	if (repository === false)
		return problem(
			"--repository must be a remote address such as host/owner/name, not a folder that is here",
		);
	const now = d.now();
	// Codex after a turn: the session's status for its branch.
	if (codexJson !== undefined && updateFields.length === 0)
		return sessionMoment(d, {
			moment: "turn",
			tool: "codex",
			session,
			to,
			start,
			dryRun: p.flags.has("dry-run"),
			...(v("workstream") ? { workstream: v("workstream") as string } : {}),
			...(v("repository") ? { repository: v("repository") as string } : {}),
		});
	const data: Record<string, string> = {};
	for (const k of updateFields) data[k] = v(k) as string;
	const candidate = {
		event_id: uuidv7(now),
		occurred_at: isoSeconds(now),
		kind: heartbeat ? "session.heartbeat" : "workstream.update",
		workstream,
		source: { tool, session },
		...(repository ? { repository } : {}),
		data,
	};
	// An update without --title for a branch Musterward has not seen yet (a
	// worktree's branch the session hooks never reported) is refused with
	// title_required. It is sent once more, titled from the branch as the
	// session hooks title it; a known workstream never gets that title, so a
	// person's title stands.
	const firstTitle =
		heartbeat || data.title !== undefined
			? null
			: branchTitle(branch ?? workstream);
	const dryRun = p.flags.has("dry-run");
	// The objective alone reports nothing else. With an update, that goes
	// first: a new branch has its workstream by the time it is named.
	const sent =
		objective !== undefined && updateFields.length === 0
			? 0
			: await sendCandidate(d, candidate, {
					to,
					start,
					policy: SEND_POLICY,
					dryRun,
					...(firstTitle ? { titleOnFirstContact: firstTitle } : {}),
				});
	if (objective === undefined || !to) return sent;
	if (sent !== 0) {
		d.err("The objective was not sent either.");
		return sent;
	}
	const k = await loadKey(d, to.label);
	if (!k.ok) {
		d.err(keyProblem(to.label, k.reason));
		return k.reason === "unavailable" ? 1 : 2;
	}
	const work = {
		origin: to.url,
		keyId: to.keyId,
		workstream,
		repository: repository || null,
	};
	if (dryRun) {
		d.out(formatRequest(objectiveRequest(work, k.key, objective, d.now())));
		return 0;
	}
	const said = await sayObjective(d, work, k.key, objective);
	d.err(said.words);
	return said.ok ? 0 : 1;
}

/** Where events go, and the key that signs them; null keeps them here. */
type Destination = { keyId: string; label: string; url: URL };

const TRAIN_TOOLS = ["gate", "cli", "claude-code", "codex"] as const;

/**
 * `mw-push train register`: one signed `train.registered` event,
 * checked, spooled and sent exactly as send sends an update.
 */
async function cmdTrain(argv: string[], d: Deps): Promise<number> {
	const start = d.now();
	const [sub, ...rest] = argv;
	if (sub !== "register") {
		d.err(sub ? "Unknown train command" : "Name a train command");
		d.err(TRAIN_USAGE);
		return 1;
	}
	const p = parseArgs(
		rest,
		["key-id", "label", "train", "head", "pr", "repository", "tool", "session"],
		["dry-run"],
	);
	const problem = (text: string) => {
		d.err(text);
		d.err(TRAIN_USAGE);
		return 1;
	};
	if (typeof p === "string") return problem(p);
	const v = (k: string) => p.values.get(k);
	const train = v("train");
	if (!train) return problem("--train names the train");
	const head = v("head")?.trim().toLowerCase();
	if (!head || !/^[0-9a-f]{40}$/.test(head))
		return problem("--head must be the train's full 40-hex head commit");
	// The pull request is what a squash or merge commit is matched by: the
	// commit that lands is not the train's head.
	const prText = v("pr");
	if (
		prText === undefined ||
		!/^[1-9]\d{0,9}$/.test(prText) ||
		Number(prText) > 2_147_483_647
	)
		return problem("--pr must be the train's pull request number");
	const pr = Number(prText);
	const tool = v("tool") ?? "cli";
	if (!(TRAIN_TOOLS as readonly string[]).includes(tool))
		return problem(`--tool must be one of ${TRAIN_TOOLS.join(", ")}`);
	const repository = await repositoryFor(d, v("repository"));
	if (repository === false)
		return problem(
			"--repository must be a remote address such as host/owner/name, not a folder that is here",
		);
	if (repository === null)
		return problem(
			"No repository: pass --repository, or run inside a clone with an origin remote",
		);
	const config = readConfig(d.home);
	let to: Destination | null = null;
	if (!localMode(d, v("key-id"))) {
		const keyId = pick(v("key-id"), d.env.MW_KEY_ID, config.key_id);
		if (!keyId || !KEY_ID.test(keyId))
			return problem(
				"A key id is needed: pass --key-id, set MW_KEY_ID, or run mw-push config set key-id <id>",
			);
		const label =
			pick(v("label"), d.env.MW_KEY_LABEL, config.label) ?? DEFAULT_LABEL;
		if (!validLabel(label))
			return problem(
				"The key label must be the plain name given to mw-push init",
			);
		const url = ingestUrl(ingestOrigin(d));
		const elsewhere = keyProblemElsewhere(d, v);
		if (!url.ok || elsewhere) {
			d.err(url.ok ? (elsewhere as string) : url.problem);
			return 2;
		}
		to = { keyId, label, url: url.url };
	}
	const now = d.now();
	return sendCandidate(
		d,
		{
			event_id: uuidv7(now),
			occurred_at: isoSeconds(now),
			kind: "train.registered",
			workstream: trainWorkstream(train),
			source: { tool, session: v("session") ?? "" },
			repository,
			data: { train, pr, head_sha: head },
		},
		{
			to,
			start,
			policy: { ...SEND_POLICY, command: "train" },
			dryRun: p.flags.has("dry-run"),
		},
	);
}

/**
 * Checks, signs and sends one event: refused here if it is not valid,
 * holds secret-shaped text or is too large; spooled before the key is read,
 * so nothing is lost; --dry-run prints the signed request instead. With no
 * destination (local mode) the event, checked the same way, is kept in this
 * computer's journal; --dry-run then prints the event.
 */
async function sendCandidate(
	d: Deps,
	candidate: Record<string, unknown>,
	o: {
		to: Destination | null;
		start: number;
		policy: Policy;
		dryRun: boolean;
		/**
		 * Refusals that are expected and need no one's attention (a session's
		 * update when the workspace's cap is reached): nothing kept, nothing
		 * said, exit 0.
		 */
		quiet?: readonly string[];
		/**
		 * The title to send again with when Musterward answers title_required:
		 * only for a workstream it does not know yet, so it never renames one.
		 */
		titleOnFirstContact?: string;
	},
): Promise<number> {
	const command = o.policy.command;
	const now = d.now();
	const checked = checkEvent(candidate, now);
	if (!checked.ok) {
		d.err("Not sent. Fix these and try again:");
		for (const problem of checked.problems) d.err(`  ${problem}`);
		logCall(d.home, now, {
			command,
			outcome: "refused_locally",
			reason: "invalid",
		});
		return 2;
	}
	const event: MwEvent = checked.event;
	const secret = findSecretField(event);
	if (secret) {
		d.err(
			`Not sent: the ${secret.field} looks like it holds a secret (${secret.rule}). Take it out and try again.`,
		);
		logCall(d.home, now, {
			command,
			outcome: "refused_locally",
			event_id: event.event_id,
			reason: `secret:${secret.rule}`,
		});
		return 2;
	}
	const body = JSON.stringify(event);
	if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
		d.err("Not sent: the event is larger than 16 KB.");
		logCall(d.home, now, {
			command,
			outcome: "refused_locally",
			event_id: event.event_id,
			reason: "too_large",
		});
		return 2;
	}

	if (!o.to) {
		if (o.dryRun) d.out(body);
		else keepLocally(d, event, command);
		return 0;
	}
	const { keyId, label, url } = o.to;
	if (o.dryRun) {
		const k = await loadKey(d, label);
		if (!k.ok) {
			d.err(keyProblem(label, k.reason));
			return k.reason === "unavailable" ? 1 : 2;
		}
		d.out(
			formatRequest(
				signRequest({
					url,
					keyId,
					privateKey: k.key,
					eventId: event.event_id,
					body,
					nowMs: now,
				}),
			),
		);
		return 0;
	}

	// Spooled before the key is read and before the first attempt, so a
	// Keychain that hangs or an interrupted hook loses nothing.
	const path = writeSpool(d, event.event_id, {
		v: 1,
		key_id: keyId,
		label,
		origin: url.origin,
		spooled_at: new Date(now).toISOString(),
		body,
	});
	const spooled: Spooled = { eventId: event.event_id, path, entry: null };
	const k = await loadKey(d, label);
	if (!k.ok) {
		if (k.reason === "unavailable") {
			logCall(d.home, d.now(), {
				command,
				outcome: "spooled",
				event_id: event.event_id,
				reason: "key_unavailable",
			});
			d.err(
				"The Keychain did not answer in time. The event is saved; send it later with: mw-push spool --flush",
			);
			return 0;
		}
		// No usable key here: this event could never be signed, so it is not kept.
		removeSpooled(path);
		d.err(keyProblem(label, k.reason));
		logCall(d.home, d.now(), {
			command,
			outcome: "refused_locally",
			event_id: event.event_id,
			reason: k.reason === "missing" ? "no_key" : `key_${k.reason}`,
		});
		return 2;
	}
	const r = await deliver(d, o.policy, {
		url,
		keyId,
		privateKey: k.key,
		eventId: event.event_id,
		body,
		startMs: o.start,
	});
	if (r.result === "rejected" && r.reason && o.quiet?.includes(r.reason)) {
		removeSpooled(path);
		logCall(d.home, d.now(), {
			command,
			outcome: "ignored",
			event_id: event.event_id,
			reason: r.reason,
		});
		return 0;
	}
	if (
		r.result === "rejected" &&
		r.reason === "title_required" &&
		o.titleOnFirstContact
	) {
		removeSpooled(path);
		logCall(d.home, d.now(), {
			command,
			outcome: "resent",
			event_id: event.event_id,
			reason: r.reason,
		});
		const { titleOnFirstContact: title, ...rest } = o;
		const later = d.now();
		return sendCandidate(
			d,
			{
				...candidate,
				event_id: uuidv7(later),
				occurred_at: isoSeconds(later),
				data: { ...(candidate.data as Record<string, unknown>), title },
			},
			rest,
		);
	}
	return finishSend(d, r, spooled, command);
}

/**
 * mw-push session start|turn|end --tool <tool>: what a coding tool's hook
 * runs when a session starts, finishes a turn (or a helper agent does), or
 * ends. Sends one session.status for the repository and branch
 * of the current folder; never on main or master, never twice in quick
 * succession (session.ts), one short attempt, then the spool. A problem is
 * exit 1, which no coding tool treats as "block".
 */
async function cmdSession(argv: string[], d: Deps): Promise<number> {
	const start = d.now();
	const [moment, ...rest] = argv;
	const problem = (text: string) => {
		d.err(text);
		d.err(
			"Usage: mw-push session start|turn|end [--tool claude-code|codex|grok-build|antigravity|cli] [--session <label>] [--workstream <slug>] [--repository <remote>] [--dry-run]",
		);
		return 1;
	};
	if (!MOMENTS.includes(moment as Moment))
		return problem("Say which moment: start, turn or end");
	const p = parseArgs(
		rest,
		["tool", "session", "key-id", "label", "workstream", "repository"],
		["dry-run"],
	);
	if (typeof p === "string") return problem(p);
	const v = (k: string) => p.values.get(k);
	const tool = v("tool") ?? "cli";
	if (!isCodingTool(tool) && tool !== "cli")
		return problem(`--tool must be ${CODING_TOOLS.join(", ")} or cli`);
	if (answersWithJson(tool) && !p.flags.has("dry-run")) d.out("{}");
	const config = readConfig(d.home);
	// The one command that runs often whether connected or not.
	if (moment === "start") tidyJournal(d);
	let to: Destination | null = null;
	if (!localMode(d, v("key-id"))) {
		const keyId = pick(v("key-id"), d.env.MW_KEY_ID, config.key_id);
		// Not connected: the hook says nothing and does nothing;
		// the call log notes it.
		if (!keyId || !KEY_ID.test(keyId)) {
			logCall(d.home, d.now(), {
				command: "session",
				outcome: "ignored",
				reason: "not_connected",
			});
			return 0;
		}
		const label =
			pick(v("label"), d.env.MW_KEY_LABEL, config.label) ?? DEFAULT_LABEL;
		if (!validLabel(label))
			return problem(
				"The key label must be the plain name given to mw-push init",
			);
		const url = ingestUrl(ingestOrigin(d));
		const elsewhere = keyProblemElsewhere(d, v);
		if (!url.ok || elsewhere) {
			d.err(url.ok ? (elsewhere as string) : url.problem);
			return 1;
		}
		to = { keyId, label, url: url.url };
	}
	// Most tools' hooks give the session's id and folder on standard input;
	// --session, when given, stands and the input is not read. Other callers'
	// standard input (a script's loop) is never taken.
	const hook =
		v("session") === undefined && tool !== "cli" && tool !== "codex"
			? parseHookInput((await d.hookInput?.()) ?? "")
			: {};
	const code = await sessionMoment(d, {
		moment: moment as Moment,
		tool: hook.tool ?? tool,
		session: v("session") ?? hook.session ?? "",
		...(hook.cwd ? { cwd: hook.cwd } : {}),
		to,
		start,
		dryRun: p.flags.has("dry-run"),
		...(v("workstream") ? { workstream: v("workstream") as string } : {}),
		...(v("repository") ? { repository: v("repository") as string } : {}),
	}); // 2 would tell some tools to block the agent.
	return code === 0 ? 0 : 1;
}

/** One session.status for the current branch, unless it adds nothing. */
async function sessionMoment(
	d: Deps,
	o: {
		moment: Moment;
		tool: string;
		session: string;
		to: Destination | null;
		start: number;
		dryRun: boolean;
		workstream?: string;
		repository?: string;
		/** The session's folder (hook input), for git; never sent. */
		cwd?: string;
	},
): Promise<number> {
	const ignored = (reason: string) => {
		logCall(d.home, d.now(), {
			command: "session",
			outcome: "ignored",
			reason,
		});
		return 0;
	};
	const branch = await d.gitBranch(o.cwd);
	const onBranch = branch !== null && !isMainBranch(branch);
	const workstream =
		pick(o.workstream, d.env.MW_WORKSTREAM) ??
		(onBranch ? (branchSlug(branch) ?? undefined) : undefined);
	// No branch of its own (main, a detached head, outside git): no workstream.
	if (workstream === undefined) return ignored("no_branch");
	const title = branchTitle(onBranch ? branch : workstream);
	const repository = await repositoryFor(d, o.repository, o.cwd);
	if (repository === false) {
		d.err(
			"--repository must be a remote address such as host/owner/name, not a folder that is here",
		);
		return 1;
	}
	const now = d.now();
	const which = {
		keyId: o.to?.keyId ?? "local",
		workstream,
		repository: repository ?? null,
		moment: o.moment,
	};
	const release = o.dryRun ? () => {} : claimMoment(d.home, now, which);
	if (release === null) return ignored("recent");
	try {
		if (!o.dryRun && !worthSending(d.home, now, which))
			return ignored("recent");
		const code = await sendCandidate(
			d,
			{
				event_id: uuidv7(now),
				occurred_at: isoSeconds(now),
				kind: "session.status",
				workstream,
				source: { tool: o.tool, session: o.session },
				...(repository ? { repository } : {}),
				data: {
					moment: o.moment,
					...(title ? { title } : {}),
					...(onBranch ? { branch } : {}),
				},
			},
			{
				to: o.to,
				start: o.start,
				policy: SESSION_POLICY,
				dryRun: o.dryRun,
				quiet: ["auto_workstream_limit", "title_required"],
			},
		);
		if (code === 0 && !o.dryRun) noteSent(d.home, now, which);
		return code;
	} finally {
		release();
	}
}

function finishSend(
	d: Deps,
	r: { result: Delivery; status?: number; reason?: string },
	s: Spooled,
	command: CallRecord["command"] = "send",
): number {
	if (r.result === "accepted") {
		removeSpooled(s.path);
		return 0;
	}
	if (r.result === "unexpected") {
		d.err(
			`Musterward answered ${r.status}, not 202, so this is probably not the ingest service. Check MW_INGEST_ORIGIN. The event stays in the spool.`,
		);
		return 1;
	}
	if (r.result === "rejected") {
		setAside(d, s);
		d.err(refusalText(r.status, r.reason));
		d.err(
			"It is kept in ~/.musterward/spool/rejected and will not be sent again.",
		);
		return 1;
	}
	logCall(d.home, d.now(), {
		command,
		outcome: "spooled",
		event_id: s.eventId,
	});
	d.err(
		"Could not reach Musterward. The event is saved; send it later with: mw-push spool --flush",
	);
	return 0;
}

/**
 * Whether the owner's priority order lets this workstream run. A problem
 * with the command itself exits 1, never 2: in a coding tool's hook, 2
 * blocks the agent, and only Musterward's own "pause" may do that.
 */
async function cmdCheck(argv: string[], given: Deps): Promise<number> {
	const startedMs = given.now();
	// The hook's input is read once and shared: standard input can be read
	// only once, and both the folder and the hook's event come from it.
	let input: Promise<string | null> | undefined;
	const d: Deps = {
		...given,
		hookInput: () => {
			input ??= given.hookInput?.() ?? Promise.resolve(null);
			return input;
		},
	};
	const problem = (text: string) => {
		d.err(text);
		d.err(CHECK_USAGE);
		return 1;
	};
	const p = parseArgs(
		argv,
		["key-id", "label", "workstream", "repository"],
		[],
	);
	if (typeof p === "string") return problem(p);
	const v = (k: string) => p.values.get(k);
	// With no workspace there is nobody to pause the work. The hooks run this
	// before every prompt and tool, so it says nothing.
	if (notConnected(d, v("key-id"))) return 0;
	const config = readConfig(d.home);
	const keyId = pick(v("key-id"), d.env.MW_KEY_ID, config.key_id);
	if (!keyId || !KEY_ID.test(keyId))
		return problem(
			"A key id is needed: pass --key-id, set MW_KEY_ID, or run mw-push config set key-id <id>",
		);
	const label =
		pick(v("label"), d.env.MW_KEY_LABEL, config.label) ?? DEFAULT_LABEL;
	if (!validLabel(label))
		return problem(
			"The key label must be the plain name given to mw-push init",
		);
	const url = ingestUrl(ingestOrigin(d));
	const elsewhere = keyProblemElsewhere(d, v);
	if (!url.ok || elsewhere) {
		d.err(url.ok ? (elsewhere as string) : url.problem);
		return 1;
	}
	let workstream = pick(v("workstream"), d.env.MW_WORKSTREAM);
	// As a coding tool's hook, the session's folder comes on standard input:
	// a desktop worktree session runs its hooks from the main checkout, so
	// the current folder's branch would be the wrong one. Read only when no
	// workstream is named.
	const hook: { cwd?: string } =
		workstream === undefined
			? parseHookInput((await d.hookInput?.()) ?? "")
			: {};
	if (workstream === undefined) {
		const branch = await d.gitBranch(hook.cwd);
		workstream =
			branch === null ? undefined : (branchSlug(branch) ?? undefined);
	}
	if (workstream === undefined)
		return problem(
			"No workstream: pass --workstream, set MW_WORKSTREAM, or run inside a git branch",
		);
	if (!WORKSTREAM_SLUG.test(workstream))
		return problem(
			"The workstream must be lowercase letters, digits and hyphens, as on the board",
		);
	const repository = await repositoryFor(d, v("repository"), hook.cwd);
	if (repository === false)
		return problem("--repository must be a remote address");
	// Read once for the whole run: the Keychain can take seconds.
	let key: Promise<KeyObject | null> | undefined;
	const loadCheckKey = () => {
		key ??= loadKey(d, label).then((k) => {
			if (k.ok) return k.key;
			d.err(keyProblem(label, k.reason));
			return null;
		});
		return key;
	};
	// Whether a request in this run was answered, and whether one was given up
	// at its time limit (ask.ts, answersForCheck).
	const asked = { answered: false, hung: false };
	const watched: Deps = {
		...d,
		fetch: async (...a) => {
			try {
				const res = await d.fetch(...a);
				asked.answered = true;
				return res;
			} catch (e) {
				const name = (e as Error | null)?.name;
				if (name === "TimeoutError" || name === "AbortError") asked.hung = true;
				throw e;
			}
		},
	};
	let away = false;
	const code = await runCheck(watched, {
		origin: url.url,
		keyId,
		slug: workstream,
		...(repository ? { repository } : {}),
		unclear: () => {
			away = true;
		},
		loadKey: loadCheckKey,
	});
	// The one thing check ever prints: an answer from the
	// owner this session has not been given yet, a request for more context,
	// the owner's words to this workstream's agent, or the owner's briefs for
	// its work, as the hook's own JSON.
	if (code === 0)
		await answersForCheck(watched, {
			keyId,
			url: url.url,
			workstream,
			repository: repository || null,
			startedMs,
			away,
			asked,
			loadKey: loadCheckKey,
		});
	return code;
}

/**
 * mw-push import: brings in a work file's history. Without --file, in a
 * terminal, it says what a work file is, offers to look for one,
 * and afterwards offers to keep it in sync. `steps: false` when the
 * background helper calls it (no step list in its log every minute).
 */
async function cmdImport(
	argv: string[],
	d: Deps,
	o: { steps?: boolean } = {},
): Promise<number> {
	const p = parseArgs(
		argv,
		["file", "key-id", "label", "workstream-prefix", "repository"],
		["watch"],
	);
	if (typeof p === "string") return usage(d, p);
	const v = (k: string) => p.values.get(k);
	const ui = uiOf(d);
	let file = v("file");
	if (!file && !ui.interactive)
		return usage(d, "Name the work file to bring in with --file <path>");
	const prefix = v("workstream-prefix");
	if (prefix !== undefined && branchSlug(prefix) !== prefix)
		return usage(
			d,
			"--workstream-prefix must be lowercase letters, digits and hyphens",
		);
	const config = readConfig(d.home);
	const keyId = pick(v("key-id"), d.env.MW_KEY_ID, config.key_id);
	if (!keyId || !KEY_ID.test(keyId))
		return usage(
			d,
			"A key id is needed: pass --key-id, set MW_KEY_ID, or run mw-push config set key-id <id>",
		);
	const label =
		pick(v("label"), d.env.MW_KEY_LABEL, config.label) ?? DEFAULT_LABEL;
	if (!validLabel(label))
		return usage(
			d,
			"The key label must be the plain name given to mw-push init",
		);
	const url = ingestUrl(ingestOrigin(d));
	const elsewhere = keyProblemElsewhere(d, v);
	if (!url.ok || elsewhere) {
		d.err(url.ok ? (elsewhere as string) : url.problem);
		return 2;
	}
	const k = await loadKey(d, label);
	if (!k.ok) {
		d.err(keyProblem(label, k.reason));
		return k.reason === "unavailable" ? 1 : 2;
	}
	const given = v("repository");
	const repository = given === undefined ? null : repositoryOption(given);
	if (given !== undefined && repository === null)
		return usage(d, "--repository must be a remote address");
	const watch = p.flags.has("watch");
	const choosing = file === undefined;
	const tilde = (f: string) => f.replace(d.home, "~");
	if (o.steps !== false)
		ui.plan("Bring in past work", [
			...(choosing ? [{ id: "choose", label: "Choose your work file" }] : []),
			{ id: "read", label: "Read the work file" },
			{
				id: "send",
				label: "Send its history to Musterward, about one update a second",
			},
			...(choosing && !watch
				? [{ id: "keep", label: "Keep it in sync in the background" }]
				: []),
			...(watch ? [{ id: "watch", label: "Watch the file for changes" }] : []),
		]);
	if (file === undefined) {
		ui.start("choose", "Looking for your work file");
		d.err(WORK_FILE_WORDS);
		const cwd = d.cwd?.() ?? process.cwd();
		ui.next(`Decide whether to look for work files in ${tilde(cwd)}`);
		const look = await ui.ask({
			title: "Look for your work file",
			lines: [
				`Only JSON files named like a board (board, programme, progress or state) in ${tilde(cwd)} and up to four folders down are opened, to check their shape. Nothing is sent until you choose one.`,
			],
			question: `Look for work files in ${tilde(cwd)}?`,
			default: true,
		});
		ui.next(null);
		const act = d.activity ?? new Activity(d.home, d.now);
		const picked = await pickWorkFile(
			{
				home: d.home,
				platform: d.platform,
				activity: act,
				ui,
				err: d.err,
				...(d.run ? { run: d.run } : {}),
			},
			look ? [cwd] : [],
			{ terminal: true },
		);
		if (!picked) {
			ui.fail("choose", "none chosen");
			for (const id of ["read", "send", "keep", "watch"])
				ui.skip(id, "nothing to bring in");
			d.err(
				"No work file was chosen, so nothing was brought in. Name one with: mw-push import --file <path>",
			);
			return 1;
		}
		file = picked;
		ui.done("choose", tilde(file));
	}
	ui.start("read", `Reading ${tilde(file)}`);
	const report = importProgress(d);
	const startedAt = d.now();
	let sending = false;
	let settled = false;
	const settle = (code: number | "pass", ok: boolean) => {
		if (settled) return;
		settled = true;
		if (code === 2 && !sending) {
			ui.fail("read", "not a work file");
			ui.skip("send", "nothing read");
		} else if (!sending) {
			ui.done("read", "nothing new to send");
			ui.skip("send", "nothing new");
		} else if (ok) ui.done("send");
		else ui.fail("send", "some were refused or are waiting");
	};
	const code = await runImport(d, {
		file,
		...(prefix ? { prefix } : {}),
		...(repository ? { repository } : {}),
		progress: async (pr) => {
			if (!sending) {
				sending = true;
				ui.done("read", `${pr.total} updates to send`);
				ui.start("send", "Sending, about one update a second");
			}
			ui.count(pr.sent, pr.total, "updates sent");
			await report(pr);
		},
		onFirstPass: (ok) => {
			settle("pass", ok);
			if (watch)
				ui.start(
					"watch",
					`Watching ${tilde(file as string)} for changes · Ctrl-C or mw-push sync stop to stop`,
				);
		},
		onStopWatching: () => ui.done("watch", "stopped"),
		keepWatching: () => {
			const at = readConfig(d.home).sync_stopped_at;
			return !at || Date.parse(at) < startedAt;
		},
		watch,
		url: url.url,
		keyId,
		label,
		privateKey: k.key,
	});
	settle(code, code === 0);
	if (choosing && !watch && code !== 2) {
		ui.start("keep", "Waiting for your answer");
		ui.next("Decide whether to keep this work file in sync");
		const keep = await ui.ask({
			title: "Keep it in sync",
			lines: [
				"The background helper brings in new entries whenever the file changes.",
				"Stop it any time: mw-push sync stop on this computer, or Stop syncing on this computer's page in Musterward.",
			],
			question: "Keep this work file in sync?",
			default: true,
		});
		ui.next(null);
		if (keep) {
			writeConfig(d.home, { board_file: file, board_sync: true });
			d.activity?.record("file", "Chose the work file to keep in sync", {
				file: tilde(file),
				change: "remembered in ~/.musterward/config.json",
			});
			const running = serviceOn(d.home);
			ui.done(
				"keep",
				running
					? "the background helper does it"
					: "once the background helper runs",
			);
			if (!running)
				d.err(
					"The background helper is not running yet, so the file is kept in sync once it is: mw-push service install",
				);
			await sendReport(d);
		} else {
			// A no also turns off a sync that was on.
			const was = readConfig(d.home).board_sync === true && stopSync(d);
			ui.skip("keep", was ? "syncing stopped" : "not now");
			if (was) await sendReport(d);
		}
	}
	return code;
}

async function cmdConfig(argv: string[], d: Deps): Promise<number> {
	const [verb, name, value, ...extra] = argv;
	if (
		verb !== "set" ||
		name === undefined ||
		value === undefined ||
		extra.length > 0
	)
		return usage(
			d,
			"Use: mw-push config set key-id <id>, mw-push config set label <name>, mw-push config set questions musterward|local, or mw-push config set local on|off",
		);
	if (!isSetting(name))
		return usage(d, "The settings are key-id, label, questions and local");
	if (!SETTINGS[name].valid(value))
		return usage(
			d,
			name === "key-id"
				? "That is not a key id: use the id your admin gave you"
				: name === "questions"
					? "questions must be musterward (ask the owner on Musterward) or local (in the coding tool only)"
					: name === "local"
						? "local must be on or off"
						: "The label must be the plain name given to mw-push init",
		);
	writeConfigValue(d.home, name, value);
	d.err(`Saved ${name} in ~/.musterward/config.json.`);
	return 0;
}

async function cmdSpool(argv: string[], d: Deps): Promise<number> {
	const p = parseArgs(argv, [], ["flush"]);
	if (typeof p === "string") return usage(d, p);
	if (p.flags.has("flush")) return flush(d);
	prune(d);
	prune(d, rejectedDir(d.home));
	const waiting = listSpool(d);
	const refused = listSpool(d, rejectedDir(d.home));
	d.out(
		`${waiting.length} ${waiting.length === 1 ? "event" : "events"} waiting to send.`,
	);
	for (const s of waiting) {
		let kind = "?";
		let workstream = "?";
		try {
			const e = JSON.parse(s.entry?.body ?? "") as Record<string, unknown>;
			kind = typeof e.kind === "string" ? e.kind : "?";
			workstream = typeof e.workstream === "string" ? e.workstream : "?";
		} catch {
			// Shown with question marks; flush sets it aside.
		}
		d.out(
			safeText(
				`  ${s.eventId}  ${kind}  ${workstream}  saved ${s.entry?.spooled_at ?? "?"}`,
			),
		);
	}
	if (refused.length > 0)
		d.out(
			`${refused.length} set aside in ${rejectedDir("~")}: refused by Musterward or no longer valid. They are not sent again.`,
		);
	return 0;
}

async function flush(d: Deps): Promise<number> {
	// The session hooks run this too: nothing to send and nowhere to send it.
	if (notConnected(d) && listSpool(d).length === 0) return 0;
	const url = ingestUrl(ingestOrigin(d));
	if (!url.ok) {
		d.err(url.problem);
		return 2;
	}
	const lock = acquireLock(d);
	if (!lock) {
		d.err("A flush is already running.");
		return 0;
	}
	let sent = 0;
	let setAsideCount = 0;
	let waiting = 0;
	let elsewhere = 0;
	try {
		prune(d);
		const keys = new Map<string, LoadResult>();
		const queue = listSpool(d);
		for (let i = 0; i < queue.length; i++) {
			const s = queue[i] as Spooled;
			if (!sendable(s, d.now())) {
				setAside(d, s);
				logCall(d.home, d.now(), {
					command: "flush",
					outcome: "rejected",
					event_id: s.eventId,
					reason: "not_valid",
				});
				setAsideCount++;
				continue;
			}
			lock.refresh();
			const { key_id: keyId, label, origin, body } = s.entry;
			if (boundFor(d, origin) !== url.url.origin) {
				waiting++;
				elsewhere++;
				continue;
			}
			if (!keys.has(label)) keys.set(label, await loadKey(d, label));
			const k = keys.get(label);
			if (!k?.ok) {
				d.err(
					`${keyProblem(label, k?.reason ?? "missing")} Its events wait in the spool.`,
				);
				waiting++;
				continue;
			}
			const privateKey = k.key;
			const r = await deliver(d, FLUSH_POLICY, {
				url: url.url,
				keyId,
				privateKey,
				eventId: s.eventId,
				body,
			});
			if (r.result === "accepted") {
				removeSpooled(s.path);
				noteQuestionSent(d.home, d.now(), s.eventId, r.body);
				sent++;
			} else if (r.result === "rejected") {
				setAside(d, s);
				d.err(`${s.eventId}: ${refusalText(r.status, r.reason)}`);
				setAsideCount++;
			} else {
				if (r.result === "unexpected")
					d.err(
						`Musterward answered ${r.status}, not 202. Check MW_INGEST_ORIGIN.`,
					);
				// Unreachable, busy or misconfigured: the rest wait for the next flush.
				waiting += queue.length - i;
				break;
			}
		}
	} finally {
		lock.release();
	}
	d.err(
		`Sent ${sent}; ${waiting} waiting; ${setAsideCount} set aside.${
			elsewhere === 0
				? ""
				: ` ${elsewhere} of them ${elsewhere === 1 ? "is" : "are"} for another address, and ${elsewhere === 1 ? "goes" : "go"} only there.`
		}`,
	);
	return 0;
}

const usageText = (d: Deps) =>
	d.extraUsage
		? USAGE.replace("\n  mw-push hooks", `\n${d.extraUsage}\n  mw-push hooks`)
		: USAGE;

function usage(d: Deps, problem?: string): number {
	if (problem) d.err(problem);
	d.err(usageText(d));
	return 2;
}

/**
 * Commands another entry point adds to these. `run` returns null
 * for a command line that is not its own, which then runs as usual.
 */
export type ExtraCommands = {
	/** Lines for the usage text, after the first one. */
	usage: string;
	run: (argv: string[], d: Deps) => Promise<number> | null;
};

/** Runs one command and returns the exit code. */
export async function main(
	argv: string[],
	deps: Partial<Deps> = {},
	extra?: ExtraCommands,
): Promise<number> {
	const d: Deps = {
		...defaultDeps(),
		...deps,
		...(extra ? { extraUsage: extra.usage } : {}),
	};
	// Names and words from a folder, a file or a server are printed all over
	// the helper: none of them may drive the terminal.
	const { out, err } = d;
	d.styled = out;
	d.out = (line) => out(safeLines(line));
	d.err = (line) => err(safeLines(line));
	d.activity ??= new Activity(d.home, d.now);
	let [command, ...rest] = argv;
	// The commands a person runs at a terminal show a dashboard (ui.ts);
	// --plain, anywhere among their options, asks for plain lines instead.
	if (command !== undefined && SHOWN.has(command) && !HELP.has(rest[0] ?? "")) {
		const plain = rest.includes("--plain");
		rest = rest.filter((a) => a !== "--plain");
		startUi(d, plain);
	}
	try {
		const added = extra?.run([command ?? "", ...rest], d);
		if (added) return await added;
		// An unknown command stays an error, whatever follows it.
		if (HELP.has(rest[0] ?? "") && USAGE.includes(`\n  mw-push ${command} `)) {
			d.out(
				command === "send"
					? SEND_USAGE
					: command === "ask"
						? ASK_USAGE
						: command === "answers"
							? ANSWERS_USAGE
							: usageText(d),
			);
			return 0;
		}
		switch (command) {
			case "init":
				return await cmdInit(rest, d);
			case "send":
				return await cmdSend(rest, d);
			case "spool":
				return await cmdSpool(rest, d);
			case "config":
				return await cmdConfig(rest, d);
			case "import":
				return await cmdImport(rest, d);
			case "check":
				return await cmdCheck(rest, d);
			case "session":
				return await cmdSession(rest, d);
			case "ask":
				return await cmdAsk(rest, d);
			case "answers":
				return await cmdAnswers(rest, d);
			case "train":
				return await cmdTrain(rest, d);
			case "merges":
				return await cmdMerges(rest, d);
			case "board":
				return await cmdBoard(rest, d);
			case "local":
				return await cmdLocal(rest, d);
			case "connect":
				return await cmdConnect(rest, d);
			case "hooks":
				return await cmdHooks(rest, d);
			case "service":
				return await cmdService(rest, d);
			case "sync":
				return await cmdSync(
					rest,
					d,
					() => flush(d),
					(file) => cmdImport(["--file", file], d, { steps: false }),
				);
			case "activity":
				return await cmdActivity(rest, d);
			case "version":
				d.out(helperVersion());
				return 0;
			case "help":
			case "--help":
			case "-h":
				d.out(usageText(d));
				return 0;
			default:
				return usage(d, command ? "Unknown command" : undefined);
		}
	} catch (e) {
		// Only the error code: a message or stack could carry a path or value.
		const code = (e as NodeJS.ErrnoException | null)?.code;
		d.err(
			`mw-push stopped: ${typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? code : "unexpected error"}`,
		);
		return 1;
	} finally {
		d.ui?.close();
	}
}

/** The commands that show what they do as a dashboard (or plain steps). */
const SHOWN = new Set(["connect", "hooks", "service", "import", "sync"]);

/**
 * Ends the program with `code`. `check` ends at once when its words are out:
 * a connection that never opens would otherwise keep the process alive for
 * its own 10 seconds after the request was given up, and the coding tool
 * throws away what a hook said once the hook runs over its limit.
 * It does not end a name lookup that hangs: `answersForCheck` covers that.
 */
export function leave(argv: string[], code: number): void {
	process.exitCode = code;
	if (argv[0] !== "check") return;
	process.stdout.write("", () =>
		process.stderr.write("", () => process.exit(code)),
	);
}

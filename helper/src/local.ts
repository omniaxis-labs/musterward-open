import { parseArgs } from "./args.ts";
import { foldJournal, pickRows, renderBoard } from "./board.ts";
import { uiOf } from "./commands.ts";
import { configUnreadable, readConfig, writeConfigValue } from "./config.ts";
import type { MwEvent } from "./event.ts";
import type { Deps } from "./index.ts";
import {
	appendJournal,
	clearJournal,
	journalBytes,
	journalDir,
	pruneJournal,
	readJournal,
} from "./journal.ts";
import { type CallRecord, logCall } from "./log.ts";
import { timeZoneOf } from "./times.ts";

/**
 * Local mode: what the helper does on a computer that is not connected to a
 * workspace. Events go to the journal (journal.ts) and `mw-push board` shows
 * them. Nothing here makes a request, and nothing kept here is sent later:
 * after connecting, only new updates go to the workspace.
 */

/**
 * Not connected, and not meant to be. A key id or an ingest origin on its
 * own, or settings that cannot be read, means a send was expected, so what
 * is missing is an error to fix, never a quiet write to this computer. A
 * computer its workspace disconnected keeps the saved origin, so it says so
 * too, until the person turns local mode on.
 */
export function notConnected(
	d: Pick<Deps, "home" | "env">,
	keyIdGiven?: string,
): boolean {
	if (keyIdGiven || d.env.MW_KEY_ID || d.env.MW_INGEST_ORIGIN) return false;
	const c = readConfig(d.home);
	if (c.key_id || configUnreadable(d.home)) return false;
	return !c.ingest_origin || c.local === "on";
}

export function localMode(
	d: Pick<Deps, "home" | "env">,
	keyIdGiven?: string,
): boolean {
	return notConnected(d, keyIdGiven) && readConfig(d.home).local !== "off";
}

/** Keeps one checked event on this computer. */
export function keepLocally(
	d: Deps,
	event: MwEvent,
	command: CallRecord["command"],
): void {
	const now = d.now();
	appendJournal(d.home, now, event);
	logCall(d.home, now, {
		command,
		outcome: "journalled",
		event_id: event.event_id,
	});
	// Which update, not what it says, so clearing the journal clears the text;
	// and never part of the activity uploaded after connecting.
	d.activity?.record(
		"file",
		"Wrote a status to this computer's local board",
		{
			file: `~/.musterward/journal/${new Date(now).toISOString().slice(0, 7)}.jsonl`,
			change: "one line added",
			event_id: event.event_id,
			kind: event.kind,
		},
		{ local: true },
	);
}

/** Old months go even after connecting; a problem never stops a hook. */
export function tidyJournal(d: Pick<Deps, "home" | "now">): void {
	try {
		pruneJournal(d.home, d.now());
	} catch {
		// Tried again at the next session.
	}
}

const CONNECT_WORDS =
	"To see work from your whole team and every computer: mw-push connect <CODE> (the code comes from your Musterward workspace)";

export async function cmdBoard(argv: string[], d: Deps): Promise<number> {
	const p = parseArgs(argv, ["repo"], ["all", "json", "plain"]);
	if (typeof p === "string") {
		d.err(p);
		d.err("Usage: mw-push board [--repo <name>] [--all] [--json] [--plain]");
		return 2;
	}
	const nowMs = d.now();
	const { events, skipped } = readJournal(d.home, nowMs);
	const repo = p.values.get("repo");
	const all = foldJournal(events);
	const rows = pickRows(all, {
		nowMs,
		all: p.flags.has("all"),
		...(repo === undefined ? {} : { repo }),
	});
	if (p.flags.has("json")) {
		d.out(
			JSON.stringify({
				v: 1,
				generated_at: new Date(nowMs).toISOString(),
				workstreams: rows,
				skipped,
			}),
		);
		return 0;
	}
	if (skipped > 0)
		d.err(
			`${skipped} ${skipped === 1 ? "line of the journal was" : "lines of the journal were"} damaged and left out.`,
		);
	const connected = Boolean(d.env.MW_KEY_ID || readConfig(d.home).key_id);
	if (connected)
		d.err(
			"This computer is connected, so new updates go to your Musterward workspace. This is what it kept before that.",
		);
	if (rows.length === 0) {
		d.err(
			all.length > 0
				? "Nothing to show here. Add --all for work finished over a week ago, or leave out --repo."
				: "No work yet. Turn on live updates with: mw-push hooks install. Each coding session on a branch of its own then shows here; main and master are left out.",
		);
		return 0;
	}
	// A terminal's width, or null when the output goes anywhere else.
	const columns = d.columns?.() ?? null;
	const plain = p.flags.has("plain") || columns === null;
	// renderBoard cleans what it shows; the colours are its own.
	const put = d.styled ?? d.out;
	for (const line of renderBoard(rows, {
		nowMs,
		timeZone: timeZoneOf(d),
		width: Math.max(20, columns ?? 100),
		color: !plain && !d.env.NO_COLOR && d.env.TERM !== "dumb",
		...(plain || connected ? {} : { footer: CONNECT_WORDS }),
	}))
		put(line);
	return 0;
}

const UNREADABLE =
	"This computer's settings, ~/.musterward/config.json, cannot be read. Repair the file, or move it away and start again.";

const LOCAL_USAGE = "Usage: mw-push local [on|off|clear [--yes]]";

export async function cmdLocal(argv: string[], d: Deps): Promise<number> {
	const [verb, ...rest] = argv;
	const yes = verb === "clear" && rest.length === 1 && rest[0] === "--yes";
	if (rest.length > 0 && !yes) {
		d.err(LOCAL_USAGE);
		return 2;
	}
	const folder = journalDir("~");
	switch (verb) {
		case undefined: {
			pruneJournal(d.home, d.now());
			const kb = Math.ceil(journalBytes(d.home) / 1024);
			d.out(
				d.env.MW_KEY_ID || readConfig(d.home).key_id
					? "Local mode is not in use: this computer is connected, and updates go to your Musterward workspace."
					: configUnreadable(d.home)
						? UNREADABLE
						: !notConnected(d)
							? "Local mode is off: this computer's connection is not complete. Connect it again (mw-push connect <CODE>), or keep updates here with: mw-push local on"
							: localMode(d)
								? "Local mode is on: updates stay on this computer. See them with: mw-push board"
								: "Local mode is off: updates are not kept. Turn it on with: mw-push local on",
			);
			d.out(`The journal is in ${folder} (${kb} KB).`);
			return 0;
		}
		case "on":
		case "off":
			// Saving one setting would replace the file, and the key id in it.
			if (configUnreadable(d.home)) {
				d.err(UNREADABLE);
				return 1;
			}
			writeConfigValue(d.home, "local", verb);
			d.err(
				verb === "on"
					? "Local mode is on. While this computer is not connected, updates are kept here for mw-push board."
					: "Local mode is off. While this computer is not connected, updates are not kept.",
			);
			return 0;
		case "clear": {
			if (!yes) {
				const sure = await uiOf(d).ask({
					title: "Clear the local board",
					lines: [`Everything in ${folder} is deleted. This cannot be undone.`],
					question: "Delete this computer's local board?",
					default: false,
				});
				if (sure !== true) {
					d.err(
						sure === null
							? "Nothing was deleted. Run it in a terminal to answer, or add --yes."
							: "Nothing was deleted.",
					);
					return 1;
				}
			}
			clearJournal(d.home);
			d.err("The local board is cleared.");
			return 0;
		}
		default:
			d.err(LOCAL_USAGE);
			return 2;
	}
}

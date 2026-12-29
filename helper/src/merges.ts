import { parseArgs } from "./args.ts";
import { readConfig } from "./config.ts";
import { ingestOrigin, keyProblemElsewhere } from "./destination.ts";
import type { Deps } from "./index.ts";
import { keyProblem, loadKey, validLabel } from "./keys.ts";
import { logCall } from "./log.ts";
import { ingestUrl, type MergesView, signMergesRead } from "./sign.ts";
import { localTime, timeZoneOf } from "./times.ts";

/**
 * Two commands for a workspace on Musterward that has merge watching on:
 *
 *  - `mw-push train register` records a train, a set of changes merged
 *    together through one pull request (in index.ts, beside send, whose
 *    checks and spool it shares);
 *  - `mw-push merges` lists the merges to a watched default branch that
 *    nothing on record explains, newest first. `--before-cutover` lists the
 *    merges from before watching was switched on.
 */

export const MERGES_USAGE =
	"Usage: mw-push merges [--unrecorded | --before-cutover] [--json] [--key-id <id>] [--label <name>]";

export const TRAIN_USAGE =
	"Usage: mw-push train register --train <name> --head <40-hex commit> --pr <number> [--repository <remote>] [--tool gate|cli|claude-code|codex] [--key-id <id>] [--label <name>] [--dry-run]";

const KEY_ID = /^[A-Za-z0-9_-]{1,100}$/;
const DEFAULT_LABEL = "default";

/** A train's name as a workstream slug, for the sender's own records. */
export function trainWorkstream(train: string): string {
	const slug = train
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 57)
		.replace(/-+$/g, "");
	return `train-${slug || "x"}`;
}

export type MergeLine = {
	repository: string;
	sha: string;
	pr: number | null;
	pushed_at: string;
	pusher: string | null;
	verdict: string;
	matched_by: string | null;
	alerted_at: string | null;
};

const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[a-z0-9][a-z0-9.-]{0,252}(\/[a-z0-9._~-]{1,100}){1,8}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;
const VERDICTS = new Set(["pending", "recorded", "unrecorded"]);

/** The server's list, keeping only rows of the expected shape. */
export function parseMerges(body: string): MergeLine[] | null {
	let json: unknown;
	try {
		json = JSON.parse(body);
	} catch {
		return null;
	}
	const list = (json as { merges?: unknown })?.merges;
	if (!Array.isArray(list)) return null;
	const out: MergeLine[] = [];
	for (const r of list.slice(0, 500)) {
		const o = r as Record<string, unknown>;
		if (
			typeof o.repository !== "string" ||
			!REPOSITORY.test(o.repository) ||
			typeof o.sha !== "string" ||
			!SHA.test(o.sha) ||
			typeof o.pushed_at !== "string" ||
			!Number.isFinite(Date.parse(o.pushed_at)) ||
			typeof o.verdict !== "string" ||
			!VERDICTS.has(o.verdict)
		)
			continue;
		out.push({
			repository: o.repository,
			sha: o.sha,
			pr:
				typeof o.pr === "number" && Number.isSafeInteger(o.pr) && o.pr > 0
					? o.pr
					: null,
			pushed_at: o.pushed_at,
			pusher:
				typeof o.pusher === "string" && LOGIN.test(o.pusher) ? o.pusher : null,
			verdict: o.verdict,
			matched_by:
				o.matched_by === "train_record" || o.matched_by === "gate_landing"
					? o.matched_by
					: null,
			alerted_at:
				typeof o.alerted_at === "string" &&
				Number.isFinite(Date.parse(o.alerted_at))
					? o.alerted_at
					: null,
		});
	}
	return out;
}

/** One line per merge, its time in the reader's own zone. */
export function mergeLine(
	m: MergeLine,
	nowMs: number,
	timeZone: string,
): string {
	const repo = m.repository.replace(/^github\.com\//, "");
	const pr = m.pr === null ? "no pull request" : `#${m.pr}`;
	const who = m.pusher ? ` by ${m.pusher}` : "";
	const how =
		m.verdict === "recorded"
			? `recorded (${m.matched_by === "gate_landing" ? "landing gate" : "train record"})`
			: m.verdict;
	return `${repo} ${pr} ${m.sha.slice(0, 7)} merged ${localTime(m.pushed_at, nowMs, timeZone)}${who}: ${how}`;
}

export async function cmdMerges(argv: string[], d: Deps): Promise<number> {
	const p = parseArgs(
		argv,
		["key-id", "label"],
		["unrecorded", "before-cutover", "json"],
	);
	if (typeof p === "string") {
		d.err(p);
		d.err(MERGES_USAGE);
		return 1;
	}
	if (p.flags.has("unrecorded") && p.flags.has("before-cutover")) {
		d.err("Give --unrecorded or --before-cutover, not both.");
		d.err(MERGES_USAGE);
		return 1;
	}
	const view: MergesView = p.flags.has("before-cutover")
		? "before-cutover"
		: "unrecorded";
	const v = (k: string) => p.values.get(k);
	const config = readConfig(d.home);
	const keyId = v("key-id") ?? d.env.MW_KEY_ID ?? config.key_id;
	if (!keyId || !KEY_ID.test(keyId)) {
		d.err(
			"This computer is not connected to Musterward: run mw-push connect, or pass --key-id",
		);
		return 1;
	}
	const label =
		v("label") ?? d.env.MW_KEY_LABEL ?? config.label ?? DEFAULT_LABEL;
	if (!validLabel(label)) {
		d.err("The key label must be the plain name given to mw-push init");
		return 1;
	}
	const url = ingestUrl(ingestOrigin(d));
	const elsewhere = keyProblemElsewhere(d, v);
	if (!url.ok || elsewhere) {
		d.err(url.ok ? (elsewhere as string) : url.problem);
		return 1;
	}
	const k = await loadKey(d, label);
	if (!k.ok) {
		d.err(keyProblem(label, k.reason));
		return 1;
	}
	const req = signMergesRead({
		origin: url.url,
		keyId,
		privateKey: k.key,
		view,
		nowMs: d.now(),
	});
	let status = 0;
	let body = "";
	try {
		const res = await d.fetch(req.url, {
			method: "GET",
			headers: req.headers,
			redirect: "manual",
			signal: d.timeout(10_000),
		});
		status = res.status;
		body = (await res.text()).slice(0, 512 * 1024);
	} catch {
		d.err("Could not reach Musterward. Try again shortly.");
		return 1;
	}
	logCall(d.home, d.now(), {
		command: "merges",
		outcome: status === 200 ? "accepted" : "unexpected_status",
		method: "GET",
		path: "/v1/merges",
		status,
	});
	if (status === 404) {
		d.err(
			"Musterward is not watching merges for this workspace yet (merge watching is off).",
		);
		return 1;
	}
	if (status !== 200) {
		d.err(
			status === 401
				? "Musterward did not accept this computer's key."
				: `Musterward answered ${status}.`,
		);
		return 1;
	}
	const merges = parseMerges(body);
	if (merges === null) {
		d.err("Musterward's answer was not a list of merges.");
		return 1;
	}
	if (p.flags.has("json")) {
		d.out(JSON.stringify({ view, merges }));
		return 0;
	}
	if (merges.length === 0) {
		d.out(
			view === "unrecorded"
				? "No unrecorded merges."
				: "No merges from before merge watching was switched on.",
		);
		return 0;
	}
	d.out(
		view === "unrecorded"
			? `${merges.length} unrecorded ${merges.length === 1 ? "merge" : "merges"} (no train record, no landing on record):`
			: `${merges.length} ${merges.length === 1 ? "merge" : "merges"} from before merge watching was switched on:`,
	);
	for (const m of merges) d.out(`  ${mergeLine(m, d.now(), timeZoneOf(d))}`);
	return 0;
}

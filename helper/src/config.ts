import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { musterwardDir, privateDir, writeFileAtomic } from "./files.ts";
import { validLabel } from "./keys.ts";
import { type ProcessRunner, runProcess } from "./proc.ts";

/**
 * Defaults, so a hook line can be as short as `mw-push send --heartbeat`.
 *
 * ~/.musterward/config.json (mode 0600) holds two ids and nothing else: the
 * key id and the key label. Neither is a secret. `send` takes each value
 * from its flag, then the environment, then this file:
 *
 * - key id: --key-id, MW_KEY_ID, config `key_id`;
 * - label: --label, MW_KEY_LABEL, config `label`, then `default`;
 * - workstream: --workstream, MW_WORKSTREAM, then the current git branch
 *   turned into a slug.
 */

export const KEY_ID = /^[A-Za-z0-9_-]{1,100}$/;
export const GIT_TIMEOUT_MS = 2_000;

export type Config = {
	key_id?: string;
	label?: string;
	/** Where events go, saved by `mw-push connect` (MW_INGEST_ORIGIN wins). */
	ingest_origin?: string;
	/** The portal the computer was connected from, for links. */
	portal_origin?: string;
	/** The name Musterward gave this computer. */
	device_name?: string;
	/** The file of past work last brought in, for the portal's "bring in past work". */
	board_file?: string;
	/**
	 * Whether the background helper keeps board_file in sync:
	 * `sync --watch` brings it in again whenever it changes.
	 */
	board_sync?: boolean;
	/**
	 * When syncing was last stopped: a running `import --watch`
	 * started before it stops watching.
	 */
	sync_stopped_at?: string;
	/**
	 * The folders the person agreed to have looked in for projects when
	 * connecting; where "Bring in past work" looks for the work file.
	 */
	project_roots?: string[];
	/**
	 * A renewal sent but not yet settled: the label of the new
	 * key (kept like any key, in the Keychain or a key file) and its public
	 * key, sent again until Musterward answers.
	 */
	pending_label?: string;
	pending_public_key?: string;
	/** Made afresh at each connection: what a remembered yes belongs to. */
	pairing_id?: string;
	/**
	 * The key a finished renewal replaced, until it is removed from this
	 * computer: set in the same write that switches keys, so a
	 * crash in between is put right on the next start.
	 */
	retired_label?: string;
	/**
	 * Where this computer's coding agents ask the owner: on
	 * Musterward (the default), or "local", in the tool's own window only.
	 */
	questions?: QuestionsMode;
	/**
	 * Whether updates are kept on this computer while it is not connected
	 * (local.ts); on unless turned off.
	 */
	local?: LocalMode;
};

/** The settings above, by name; each is checked when read. */
const KNOWN: Record<keyof Config, true> = {
	key_id: true,
	label: true,
	ingest_origin: true,
	portal_origin: true,
	device_name: true,
	board_file: true,
	board_sync: true,
	sync_stopped_at: true,
	project_roots: true,
	pending_label: true,
	pending_public_key: true,
	pairing_id: true,
	retired_label: true,
	questions: true,
	local: true,
};

export const LOCAL_MODES = ["on", "off"] as const;
export type LocalMode = (typeof LOCAL_MODES)[number];

export const QUESTIONS_MODES = ["musterward", "local"] as const;
export type QuestionsMode = (typeof QUESTIONS_MODES)[number];

const ORIGIN = /^https?:\/\/[^\s/?#]+$/;

export function configPath(home: string): string {
	return join(musterwardDir(home), "config.json");
}

/**
 * The saved settings. A value that is not valid is ignored. A setting this
 * helper does not know (a newer helper's, or another program's) comes along
 * unchecked, so that rewriting the file never loses it.
 */
export function readConfig(home: string): Config {
	const path = configPath(home);
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<
			string,
			unknown
		>;
		const out: Config = Object.fromEntries(
			Object.entries(raw).filter(([name]) => !Object.hasOwn(KNOWN, name)),
		) as Config;
		if (typeof raw.key_id === "string" && KEY_ID.test(raw.key_id))
			out.key_id = raw.key_id;
		if (typeof raw.label === "string" && validLabel(raw.label))
			out.label = raw.label;
		if (typeof raw.ingest_origin === "string" && ORIGIN.test(raw.ingest_origin))
			out.ingest_origin = raw.ingest_origin;
		if (typeof raw.portal_origin === "string" && ORIGIN.test(raw.portal_origin))
			out.portal_origin = raw.portal_origin;
		if (
			typeof raw.device_name === "string" &&
			raw.device_name.length <= 80 &&
			![...raw.device_name].some((c) => c < " ")
		)
			out.device_name = raw.device_name;
		if (
			typeof raw.board_file === "string" &&
			raw.board_file.startsWith("/") &&
			raw.board_file.length <= 1024
		)
			out.board_file = raw.board_file;
		if (typeof raw.board_sync === "boolean") out.board_sync = raw.board_sync;
		if (
			typeof raw.sync_stopped_at === "string" &&
			Number.isFinite(Date.parse(raw.sync_stopped_at))
		)
			out.sync_stopped_at = raw.sync_stopped_at;
		if (
			Array.isArray(raw.project_roots) &&
			raw.project_roots.length <= 10 &&
			raw.project_roots.every(
				(r) => typeof r === "string" && r.startsWith("/") && r.length <= 1024,
			)
		)
			out.project_roots = raw.project_roots as string[];
		if (typeof raw.pending_label === "string" && validLabel(raw.pending_label))
			out.pending_label = raw.pending_label;
		if (
			typeof raw.pending_public_key === "string" &&
			/^[A-Za-z0-9_-]{43}$/.test(raw.pending_public_key)
		)
			out.pending_public_key = raw.pending_public_key;
		if (typeof raw.retired_label === "string" && validLabel(raw.retired_label))
			out.retired_label = raw.retired_label;
		if (
			typeof raw.pairing_id === "string" &&
			/^[0-9a-f-]{36}$/.test(raw.pairing_id)
		)
			out.pairing_id = raw.pairing_id;
		if (
			typeof raw.questions === "string" &&
			(QUESTIONS_MODES as readonly string[]).includes(raw.questions)
		)
			out.questions = raw.questions as QuestionsMode;
		if (raw.local === "on" || raw.local === "off") out.local = raw.local;
		return out;
	} catch {
		return {};
	}
}

/** Settings that are there but cannot be read; readConfig gives none then. */
export function configUnreadable(home: string): boolean {
	const path = configPath(home);
	if (!existsSync(path)) return false;
	try {
		const v: unknown = JSON.parse(readFileSync(path, "utf8"));
		return typeof v !== "object" || v === null || Array.isArray(v);
	} catch {
		return true;
	}
}

export const SETTINGS = {
	"key-id": { field: "key_id", valid: (v: string) => KEY_ID.test(v) },
	label: { field: "label", valid: validLabel },
	questions: {
		field: "questions",
		valid: (v: string) => (QUESTIONS_MODES as readonly string[]).includes(v),
	},
	local: {
		field: "local",
		valid: (v: string) => (LOCAL_MODES as readonly string[]).includes(v),
	},
} as const;

export type Setting = keyof typeof SETTINGS;

export function isSetting(name: string): name is Setting {
	return Object.hasOwn(SETTINGS, name);
}

/** Saves several values at once (connect), and any a caller adds of its own. */
export function writeConfig(
	home: string,
	values: Config & Record<string, unknown>,
): void {
	const next: Config = { ...readConfig(home), ...values };
	privateDir(home);
	writeFileAtomic(configPath(home), `${JSON.stringify(next)}\n`);
}

/** Forgets some values. */
export function clearConfig(home: string, names: Array<keyof Config>): void {
	updateConfig(home, {}, names);
}

/**
 * Sets some values and forgets others in one write (written to a temporary
 * file, flushed, then renamed over the config), so either all of it
 * happened or none did.
 */
export function updateConfig(
	home: string,
	values: Config,
	drop: Array<keyof Config>,
): void {
	const next: Config = { ...readConfig(home), ...values };
	for (const n of drop) delete next[n];
	privateDir(home);
	writeFileAtomic(configPath(home), `${JSON.stringify(next)}\n`);
}

export function writeConfigValue(
	home: string,
	name: Setting,
	value: string,
): void {
	const next: Config = { ...readConfig(home), [SETTINGS[name].field]: value };
	privateDir(home);
	writeFileAtomic(configPath(home), `${JSON.stringify(next)}\n`);
}

/**
 * The current branch, read with `git rev-parse --abbrev-ref HEAD` in `cwd`,
 * without a shell and killed after 2 s. Null outside a repository, on a
 * detached head, or if git is missing or slow.
 */
export async function gitBranch(
	cwd: string,
	run: ProcessRunner = runProcess,
): Promise<string | null> {
	const r = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
		cwd,
		timeoutMs: GIT_TIMEOUT_MS,
	});
	const name = r.stdout.trim();
	return r.code === 0 && name !== "" && name !== "HEAD" ? name : null;
}

/** A branch name as a workstream slug: lowercase letters, digits and single hyphens, at most 63. */
export function branchSlug(branch: string): string | null {
	if (branch === "HEAD") return null;
	const slug = branch
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 63)
		.replace(/-+$/, "");
	return slug === "" ? null : slug;
}

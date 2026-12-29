import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { maskCode } from "./activity.ts";
import { readConfig, writeConfig } from "./config.ts";
import { type DeviceReport, reportDevice } from "./device.ts";
import {
	computerName,
	detectTools,
	findProjects,
	osName,
	type Project,
	tilde,
} from "./facts.ts";
import { hooksState } from "./hooks.ts";
import type { Deps } from "./index.ts";
import { verifyPhrase } from "./intake/phrase.ts";
import { deleteKey, initKey, type KeyStore, loadKey } from "./keys.ts";
import { forgetApprovals } from "./requests.ts";
import { serviceOn } from "./service.ts";
import { toolName } from "./tools.ts";
import { PlainUi, safeText, type Ui } from "./ui.ts";

/**
 * mw-push connect <CODE>: connects this computer to a Musterward workspace
 * from the code its portal shows.
 *
 *   1. reads the computer's name, OS, agent tools and the git repositories
 *      in the folders you name (facts.ts), each step shown and logged;
 *   2. makes a key pair: the private key stays in the macOS Keychain (or a
 *      0600 file elsewhere) and never leaves this computer;
 *   3. sends the public key and those facts with the code
 *      (POST /v1/pair/submit), then asks every 2 seconds whether an admin
 *      approved it (POST /v1/pair/poll);
 *   4. once approved, saves the key id and where to send updates in
 *      ~/.musterward/config.json, and tells Musterward how the computer is
 *      set up, with the activity log so far.
 */

export const POLL_EVERY_MS = 2_000;
/** A code lives ten minutes; a little longer covers the clocks. */
export const POLL_FOR_MS = 11 * 60_000;
const LABELS = [
	"musterward",
	...Array.from({ length: 8 }, (_, i) => `musterward-${i + 2}`),
];
const CODE = /^[A-Za-z2-9]{4}-?[A-Za-z2-9]{4}$/;

export function helperVersion(): string {
	try {
		const p = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		) as { version?: unknown };
		return typeof p.version === "string" ? p.version : "unknown";
	} catch {
		return "unknown";
	}
}

type Answer = { status: number | null; json: Record<string, unknown> | null };

async function postJson(
	d: Deps,
	origin: URL,
	path: string,
	body: Record<string, unknown>,
	shown: Record<string, unknown>,
	summary: (a: Answer) => string,
	quiet = false,
): Promise<Answer> {
	const url = new URL(path, origin.origin);
	const text = JSON.stringify(body);
	let a: Answer = { status: null, json: null };
	try {
		const res = await d.fetch(url.href, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: text,
			redirect: "manual",
			signal: d.timeout(10_000),
		});
		let json: Record<string, unknown> | null = null;
		try {
			json = (await res.json()) as Record<string, unknown>;
		} catch {
			json = null;
		}
		a = { status: res.status, json };
	} catch {
		a = { status: null, json: null };
	}
	if (!quiet)
		d.activity?.record(a.status === null ? "error" : "request", summary(a), {
			method: "POST",
			path,
			...(a.status === null ? {} : { status: a.status }),
			bytes: Buffer.byteLength(text),
			body: shown,
		});
	return a;
}

export type ConnectInput = {
	code: string;
	ingest: URL;
	portal?: string;
	/** Folders named with --projects: looked in, then asked about. */
	projects: string[];
	/** The current folder, offered (looked in only after a yes). */
	offerFolder?: string | null;
	/** Send the projects found without asking (--yes). */
	yes?: boolean;
	store: KeyStore;
	/** Starts the background helper, when the person agrees at the end. */
	startService?: () => Promise<boolean>;
	/**
	 * Run by the install script (--after-install): its steps (Node.js,
	 * the checked download, the install) are shown as the first ones, done.
	 */
	afterInstall?: boolean;
	/** The dashboard's title, when not "Connect this computer". */
	title?: string;
	/** The tools and projects to send, given here instead of looked for. */
	facts?: { tools: ReturnType<typeof detectTools>; projects: Project[] };
	/** More settings to save with the connection. */
	settings?: Record<string, unknown>;
	/**
	 * How to end, when nothing more is set up here: why the background
	 * helper's step is left out, and the closing words.
	 */
	closing?: { service: string; words: (name: string) => string[] };
};

/** A project as it is shown: one line, whatever the folder is called. */
const projectLine = (p: Project): string =>
	safeText(
		`${p.name}${p.repository ? `  (${p.repository})` : "  (no repository)"}`,
	);

/** The install script's own steps, shown first and done. */
export const INSTALL_STEPS = [
	{ id: "node", label: "Check this computer has Node.js 24 or later" },
	{ id: "download", label: "Download the helper and check it is genuine" },
	{ id: "install", label: "Install the helper and the musterward command" },
];

export const CONNECT_STEPS = [
	{ id: "facts", label: "Read this computer's name, system and coding tools" },
	{ id: "projects", label: "Choose which projects to tell Musterward about" },
	{
		id: "key",
		label: "Make this computer's key (the private part never leaves it)",
	},
	{ id: "send", label: "Send the connection request" },
	{ id: "approve", label: "Wait for an admin to approve it in Musterward" },
	{ id: "save", label: "Save the connection" },
	{ id: "service", label: "Keep the helper running in the background" },
];

function uiFor(d: Deps): Ui {
	d.ui ??= new PlainUi({
		err: d.err,
		...(d.confirm ? { confirm: d.confirm } : {}),
		...(d.readLine ? { readLine: d.readLine } : {}),
	});
	return d.ui;
}

/**
 * The projects to send: folders are looked in only when named
 * with --projects or after a yes to looking in the current folder; what was
 * found is listed and sent only after a yes (or --yes). With nobody to ask
 * (no terminal), nothing is looked in and nothing is sent.
 */
async function chooseProjects(
	d: Deps,
	fd: Parameters<typeof findProjects>[0],
	input: ConnectInput,
	looked: string[],
): Promise<Project[]> {
	const ui = uiFor(d);
	const roots = [...input.projects];
	if (roots.length === 0 && input.offerFolder) {
		const where = safeText(tilde(d.home, input.offerFolder));
		ui.next(`Decide whether to look for your projects in ${where}`);
		const look = input.yes
			? true
			: await ui.ask({
					title: "Look for your projects",
					lines: [
						`Musterward files each update under the right product by the project's repository address.`,
						`Only folder names and their repository addresses (git remote get-url origin) in ${where} are read. No file contents, no code.`,
					],
					question: `Look for your projects in ${where}?`,
					default: false,
				});
		ui.next(null);
		if (look === null) {
			d.err(
				"No projects are sent: there is no terminal to ask in. Add them later in a terminal with: mw-push connect … --projects <folder>",
			);
			return [];
		}
		if (!look) {
			d.err("No folders were looked in, and no projects will be sent.");
			return [];
		}
		roots.push(input.offerFolder);
	}
	if (roots.length === 0) return [];
	looked.push(...roots);
	const found = await findProjects(fd, roots);
	if (found.length === 0) {
		d.err("No projects with a repository were found.");
		return [];
	}
	d.err(
		`Found ${found.length} ${found.length === 1 ? "project" : "projects"}:`,
	);
	for (const p of found) d.err(`  ${projectLine(p)}`);
	ui.next("Decide whether to send these project names to Musterward");
	const send =
		input.yes ||
		(await ui.ask({
			title: "Send your projects",
			lines: found.map(projectLine),
			question: "Send these names and addresses to Musterward?",
			default: false,
		})) === true;
	ui.next(null);
	if (!send) {
		d.err("No projects will be sent.");
		return [];
	}
	return found;
}

export async function runConnect(
	d: Deps,
	input: ConnectInput,
): Promise<number> {
	const act = d.activity;
	if (!act) throw new Error("no activity log");
	if (!CODE.test(input.code.trim())) {
		d.err(
			"That does not look like a connection code (four letters or digits, a dash, four more).",
		);
		return 2;
	}
	const code = input.code.trim().toUpperCase();
	const ui = uiFor(d);
	const given = input.facts;
	ui.plan(input.title ?? "Connect this computer", [
		...(input.afterInstall
			? INSTALL_STEPS.map((s) => ({ ...s, state: "done" as const }))
			: []),
		...CONNECT_STEPS,
	]);
	act.echo = (line) => ui.log(line);
	d.err("Connecting this computer to Musterward. Each step is listed as it");
	d.err("happens and kept in ~/.musterward/activity.log (mw-push activity).");
	const failAt = (id: string, why: string) => {
		ui.fail(id, why);
		const at = CONNECT_STEPS.findIndex((s) => s.id === id);
		for (const s of CONNECT_STEPS.slice(at + 1)) ui.skip(s.id, "not reached");
	};

	const fd = { ...d, activity: act };
	ui.start("facts");
	const name = await computerName(fd);
	const os = await osName(fd);
	const shownName = safeText(name);
	const tools = given ? given.tools : detectTools(fd);
	ui.done("facts", [name, os, ...tools.map(toolName)].join(" · "));
	ui.start("projects");
	const looked: string[] = [];
	const projects: Project[] = given
		? given.projects
		: await chooseProjects(d, fd, input, looked);
	if (projects.length > 0)
		ui.done(
			"projects",
			`${projects.length} ${projects.length === 1 ? "project" : "projects"}`,
		);
	else ui.skip("projects", "none sent");
	const previous = readConfig(d.home).label;
	ui.start("key");

	let label: string | null = null;
	let publicKey = "";
	for (const l of LABELS) {
		const r = await initKey(d, l, input.store);
		if (r.ok) {
			label = l;
			publicKey = r.publicKeyB64;
			break;
		}
		if (r.code === 1) {
			failAt("key", "the key store did not answer");
			d.err(r.problem);
			return 1;
		}
	}
	if (label === null) {
		failAt("key", "nine keys already exist");
		d.err("Could not make a key: nine keys already exist on this computer.");
		return 1;
	}
	act.record(
		"file",
		"Made this computer's key pair. The private key stays on this computer",
		{
			file:
				input.store === "keychain"
					? `macOS Keychain, service musterward, account ${label}`
					: `~/.musterward/keys/${label} (readable by you only)`,
			change: "created; only the public key is sent",
			public_key: publicKey,
		},
	);
	ui.done(
		"key",
		input.store === "keychain" ? "in the macOS Keychain" : "in a private file",
	);
	ui.start("send");

	const facts = {
		computer_name: name,
		os,
		tools,
		projects,
		helper_version: helperVersion(),
	};
	const submitted = await postJson(
		d,
		input.ingest,
		"/v1/pair/submit",
		{ code, public_key: publicKey, ...facts },
		{ code: maskCode(code), public_key: publicKey, ...facts },
		(a) =>
			a.status === 202
				? "Sent this computer's name, tools, projects and public key to Musterward"
				: `Musterward did not take the connection code (${a.status ?? "not reached"})`,
	);
	if (submitted.status !== 202)
		failAt(
			"send",
			submitted.status === null
				? "Musterward was not reached"
				: `Musterward answered ${submitted.status}`,
		);
	if (submitted.status === 404) {
		await deleteKey(d, label);
		d.err(
			"That code is not valid or has expired. Start again in Musterward to get a new one.",
		);
		return 2;
	}
	if (submitted.status === 413) {
		await deleteKey(d, label);
		d.err(
			"Too many projects to send at once. Run the command again with --projects naming fewer folders.",
		);
		return 2;
	}
	if (submitted.status === 429) {
		await deleteKey(d, label);
		d.err(
			"Too many tries from this network just now. Wait a while, then start again in Musterward.",
		);
		return 1;
	}
	if (submitted.status !== 202) {
		d.err(
			submitted.status === null
				? "Could not reach Musterward. Check your connection and run the command again."
				: `Musterward answered ${submitted.status}. Run the command again, or start again in Musterward.`,
		);
		return 1;
	}

	ui.done("send");
	const phrase = verifyPhrase(publicKey);
	ui.wait(
		"approve",
		`Waiting for an admin to approve "${shownName}" in Musterward`,
	);
	ui.next(
		`In Musterward, check it shows the words "${phrase}", then approve "${shownName}". The code works for 10 minutes.`,
	);
	d.err("");
	d.err(`Check that Musterward shows the same words: ${phrase}`);
	act.record("state", `Showed the check phrase ${phrase}`, {
		phrase,
		why: "the admin checks the portal shows the same phrase before approving",
	});
	d.err(`Waiting for an admin to approve "${shownName}" in Musterward…`);
	act.record(
		"request",
		"Asking Musterward every 2 seconds whether this computer was approved",
		{
			method: "POST",
			path: "/v1/pair/poll",
			body: { code: maskCode(code), public_key: publicKey },
		},
	);
	const until = d.now() + POLL_FOR_MS;
	let keyId: string | null = null;
	let deviceName = shownName;
	let minutesShown = -1;
	while (d.now() < until) {
		const left = Math.max(1, Math.ceil((until - d.now() - 60_000) / 60_000));
		if (left !== minutesShown) {
			minutesShown = left;
			ui.now(
				`Waiting for approval in Musterward · about ${left} ${left === 1 ? "minute" : "minutes"} left on the code`,
			);
		}
		await d.sleep(POLL_EVERY_MS);
		const a = await postJson(
			d,
			input.ingest,
			"/v1/pair/poll",
			{ code, public_key: publicKey },
			{},
			() => "",
			true,
		);
		const state = a.json?.state;
		if (a.status === 200 && state === "approved") {
			const k = a.json?.key_id;
			if (typeof k === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(k)) {
				keyId = k;
				if (typeof a.json?.device_name === "string")
					deviceName = safeText(a.json.device_name.slice(0, 80));
				act.record("request", "Musterward approved this computer", {
					method: "POST",
					path: "/v1/pair/poll",
					status: 200,
					key_id: k,
				});
				break;
			}
		}
		if (state === "conflict") {
			ui.next(null);
			failAt("approve", "another computer tried the same code");
			act.record(
				"error",
				"Another computer tried the same connection code, so it cannot be used",
				{ method: "POST", path: "/v1/pair/poll", status: 200 },
			);
			await deleteKey(d, label);
			d.err(
				"Another computer also tried this code, so Musterward will not approve it. Start again in Musterward to get a new code, and keep it to yourself.",
			);
			return 2;
		}
		if (a.status === 404 || state === "expired") {
			ui.next(null);
			failAt("approve", "the code expired");
			await deleteKey(d, label);
			act.record(
				"error",
				"The connection code expired before it was approved",
				{
					method: "POST",
					path: "/v1/pair/poll",
					...(a.status === null ? {} : { status: a.status }),
				},
			);
			d.err(
				"The code expired before it was approved. Start again in Musterward to get a new one.",
			);
			return 2;
		}
	}
	ui.next(null);
	if (keyId === null) {
		failAt("approve", "no approval came in time");
		d.err(
			"No approval came in time. Start again in Musterward to get a new code.",
		);
		return 2;
	}
	ui.done("approve", `as "${deviceName}"`);
	ui.start("save");

	// A new connection: nothing allowed before carries over.
	forgetApprovals(d.home);
	writeConfig(d.home, {
		pairing_id: randomUUID(),
		key_id: keyId,
		label,
		ingest_origin: input.ingest.origin,
		...(input.portal ? { portal_origin: input.portal } : {}),
		device_name: deviceName,
		// Where the person let the helper look; "Bring in past work" looks
		// for the work file there too.
		...(looked.length > 0 ? { project_roots: looked.slice(0, 10) } : {}),
		...input.settings,
	});
	act.record("file", "Saved the key id and where to send updates", {
		file: "~/.musterward/config.json",
		change: `key id ${keyId}, label ${label}, updates to ${input.ingest.origin}`,
	});
	// The key from an earlier connection is no longer used.
	if (previous && previous !== label && (await deleteKey(d, previous)))
		act.record(
			"file",
			"Removed the key from this computer's earlier connection",
			{
				file:
					input.store === "keychain"
						? `macOS Keychain, service musterward, account ${previous}`
						: `~/.musterward/keys/${previous}`,
				change: "deleted",
			},
		);

	if (input.closing) {
		ui.done("save", "~/.musterward/config.json");
		ui.skip("service", input.closing.service);
		d.err("");
		for (const line of input.closing.words(deviceName)) d.err(line);
		return 0;
	}
	const report: DeviceReport = {
		helper_version: facts.helper_version,
		os,
		tools,
		projects,
		hooks: hooksState(d.home),
		service: serviceOn(d.home),
	};
	const k = await loadKey(d, label);
	if (k.ok)
		await reportDevice(
			{ now: d.now, fetch: d.fetch, timeout: d.timeout, activity: act },
			{ origin: input.ingest, keyId, privateKey: k.key, report },
		);

	ui.done("save", "~/.musterward/config.json");
	d.err("");
	d.err(`Connected as "${deviceName}".`);
	d.err(
		"The next steps are buttons in Musterward: turn on live updates, bring in past work, keep running in the background. This computer asks you before it does each one.",
	);
	d.err(
		"For Musterward's buttons to reach this computer, the helper keeps running in the background (macOS).",
	);
	if (d.platform === "darwin" && input.startService) {
		ui.start("service", "Waiting for your answer");
		ui.next("Decide whether to keep the helper running in the background");
		const keep = await ui.ask({
			title: "Keep the helper running in the background",
			lines: [
				"macOS starts it when you log in. It sends your updates every minute, retries when you are offline, and picks up the steps you start in Musterward, asking you here first.",
				"Stop it any time with: mw-push service remove",
			],
			question: "Keep the helper running in the background now?",
			default: true,
		});
		ui.next(null);
		if (keep) {
			const started = await input.startService();
			if (started) ui.done("service");
			else ui.fail("service", "macOS did not start it");
		} else
			ui.skip(
				"service",
				keep === null ? "nobody to ask" : "not now; mw-push service install",
			);
	} else
		ui.skip(
			"service",
			d.platform === "darwin" ? "not asked" : "macOS only for now",
		);
	ui.next(
		`Go back to Musterward: "${deviceName}" is connected, and its next steps are buttons there.`,
	);
	d.err("See everything the helper did: mw-push activity");
	return 0;
}

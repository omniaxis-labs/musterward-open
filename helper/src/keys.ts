import {
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
} from "node:crypto";
import {
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { musterwardDir, privateDir, writeFileAtomic } from "./files.ts";
import { runProcess } from "./proc.ts";

/**
 * The private key is a 32-byte Ed25519 seed, kept as base64url in one of two
 * places:
 *
 * - the macOS Keychain, service `musterward`, account `<label>`. The seed is
 *   handed to `/usr/bin/security` on its standard input (`security -i` reads
 *   commands from stdin), never as an argument, because arguments are visible
 *   to every user through `ps`. An item created this way has no list of
 *   trusted apps beyond `security` itself, which any process running as the
 *   same user can run, so it is as readable as a 0600 file: no more, no less;
 * - `~/.musterward/keys/<label>`, mode 0600 in a 0700 directory. A key file
 *   that the group or others can read is refused.
 *
 * The seed never appears in arguments, environment variables, output, the
 * call log, the spool or an error message. Every `security` call is killed
 * after 3 s, so a Keychain prompt nobody answers cannot hold a hook.
 */

export const KEYCHAIN_SERVICE = "musterward";
const SECURITY_BIN = "/usr/bin/security";
export const SECURITY_TIMEOUT_MS = 3_000;
/** PKCS#8 header that precedes a raw 32-byte Ed25519 seed. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SEED = /^[A-Za-z0-9_-]{43}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A temporary file older than this in keys/ was left by a crash. */
const TMP_STALE_MS = 60_000;

export type KeyStore = "keychain" | "file";

/** Runs `security` with these arguments and optional stdin. */
export type SecurityRunner = (
	args: string[],
	stdin?: string,
) => Promise<{ code: number; stdout: string }>;

export type KeyDeps = {
	home: string;
	platform: NodeJS.Platform;
	runSecurity: SecurityRunner;
};

export function validLabel(label: string): boolean {
	return LABEL.test(label);
}

export function keysDir(home: string): string {
	return join(musterwardDir(home), "keys");
}

/** `security`, without a shell, killed after `timeoutMs`. */
export function securityRunner(
	bin = SECURITY_BIN,
	timeoutMs = SECURITY_TIMEOUT_MS,
): SecurityRunner {
	return (args, stdin) =>
		runProcess(bin, args, {
			timeoutMs,
			...(stdin === undefined ? {} : { stdin }),
		});
}

export function newKeyPair(): { privateKey: KeyObject; publicKeyB64: string } {
	const { privateKey } = generateKeyPairSync("ed25519");
	return { privateKey, publicKeyB64: publicKeyOf(privateKey) };
}

/** The raw 32-byte public key, base64url: what the admin pastes. */
export function publicKeyOf(privateKey: KeyObject): string {
	const jwk = createPublicKey(privateKey).export({ format: "jwk" });
	return String(jwk.x);
}

function seedOf(privateKey: KeyObject): string {
	return String(privateKey.export({ format: "jwk" }).d);
}

function keyFromSeed(seed: string): KeyObject | null {
	if (!SEED.test(seed)) return null;
	const raw = Buffer.from(seed, "base64url");
	if (raw.length !== 32) return null;
	try {
		return createPrivateKey({
			key: Buffer.concat([PKCS8_PREFIX, raw]),
			format: "der",
			type: "pkcs8",
		});
	} catch {
		return null;
	}
}

const itemArgs = (label: string) => ["-s", KEYCHAIN_SERVICE, "-a", label];

type KeychainRead =
	| { status: "ok"; seed: string }
	| { status: "missing" }
	| { status: "unavailable" };

async function keychainRead(d: KeyDeps, label: string): Promise<KeychainRead> {
	const r = await d.runSecurity([
		"find-generic-password",
		...itemArgs(label),
		"-w",
	]);
	if (r.code === 0) return { status: "ok", seed: r.stdout.trim() };
	// 44 is errSecItemNotFound; anything else (a timeout, a locked Keychain,
	// a refused prompt) says nothing about whether the key exists.
	return r.code === 44 ? { status: "missing" } : { status: "unavailable" };
}

/** Removes temporary files a crash left in keys/. */
function cleanKeyTemps(home: string): void {
	const dir = keysDir(home);
	if (!existsSync(dir)) return;
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".tmp")) continue;
		const p = join(dir, name);
		try {
			if (Date.now() - statSync(p).mtimeMs > TMP_STALE_MS)
				rmSync(p, { force: true });
		} catch {
			// Already gone.
		}
	}
}

export type InitResult =
	| { ok: true; publicKeyB64: string; store: KeyStore }
	| { ok: false; problem: string; code: 1 | 2 };

export async function initKey(
	d: KeyDeps,
	label: string,
	store: KeyStore,
): Promise<InitResult> {
	if (!validLabel(label))
		return {
			ok: false,
			code: 2,
			problem:
				"--label must be a plain name of letters, digits, dots, hyphens or underscores, up to 64 characters",
		};
	const { privateKey, publicKeyB64 } = newKeyPair();
	const seed = seedOf(privateKey);
	const exists = {
		ok: false as const,
		code: 2 as const,
		problem: `A key named ${label} already exists. Choose another --label.`,
	};

	if (store === "file") {
		cleanKeyTemps(d.home);
		const path = join(keysDir(d.home), label);
		if (existsSync(path)) return exists;
		privateDir(d.home, "keys");
		if (!writeFileAtomic(path, `${seed}\n`, { exclusive: true })) return exists;
		return { ok: true, publicKeyB64, store };
	}

	const before = await keychainRead(d, label);
	if (before.status === "ok")
		return {
			...exists,
			problem: `The Keychain already holds a key named ${label}. Choose another --label.`,
		};
	if (before.status === "unavailable")
		return {
			ok: false,
			code: 1,
			problem:
				"The Keychain did not answer. Unlock it and try again, or use --store file.",
		};
	// The label and seed are both from fixed character sets, so the command
	// line needs no quoting.
	const added = await d.runSecurity(
		["-i"],
		`add-generic-password -s ${KEYCHAIN_SERVICE} -a ${label} -w ${seed}\n`,
	);
	const back = await keychainRead(d, label);
	if (back.status !== "ok" || back.seed !== seed) {
		// The item may exist in a broken state; remove it so init can run again.
		if (added.code === 0 || back.status === "ok")
			await d.runSecurity(["delete-generic-password", ...itemArgs(label)]);
		return {
			ok: false,
			code: 1,
			problem:
				"The key could not be saved in the Keychain. Try again, or use --store file.",
		};
	}
	return { ok: true, publicKeyB64, store };
}

export type LoadResult =
	| { ok: true; key: KeyObject }
	/**
	 * missing: no key with this label; insecure: the key file is readable by
	 * others; invalid: the stored value is not a key; unavailable: the
	 * Keychain did not answer in time or refused.
	 */
	| { ok: false; reason: "missing" | "insecure" | "invalid" | "unavailable" };

/** The private key for a label: the file if there is one, else the Keychain on macOS. */
export async function loadKey(d: KeyDeps, label: string): Promise<LoadResult> {
	if (!validLabel(label)) return { ok: false, reason: "missing" };
	const path = join(keysDir(d.home), label);
	if (existsSync(path)) {
		if ((statSync(path).mode & 0o077) !== 0)
			return { ok: false, reason: "insecure" };
		const key = keyFromSeed(readFileSync(path, "utf8").trim());
		return key ? { ok: true, key } : { ok: false, reason: "invalid" };
	}
	if (d.platform !== "darwin") return { ok: false, reason: "missing" };
	const r = await keychainRead(d, label);
	if (r.status !== "ok") return { ok: false, reason: r.status };
	const key = keyFromSeed(r.seed);
	return key ? { ok: true, key } : { ok: false, reason: "invalid" };
}

/**
 * Removes a key this helper no longer uses (a computer connected again, a
 * key renewed, or a computer Musterward disconnected): the key
 * file, or the Keychain item. True when something was removed.
 */
export async function deleteKey(d: KeyDeps, label: string): Promise<boolean> {
	if (!validLabel(label)) return false;
	const path = join(keysDir(d.home), label);
	if (existsSync(path)) {
		rmSync(path, { force: true });
		return true;
	}
	if (d.platform !== "darwin") return false;
	const r = await d.runSecurity([
		"delete-generic-password",
		...itemArgs(label),
	]);
	return r.code === 0;
}

/** Plain words for a key that could not be loaded. Names the label, never a value. */
export function keyProblem(
	label: string,
	reason: Exclude<LoadResult, { ok: true }>["reason"],
): string {
	switch (reason) {
		case "missing":
			return `No private key named ${label} on this computer. Run: mw-push init --label ${label}`;
		case "insecure":
			return `The key file ~/.musterward/keys/${label} can be read by other users, so it was not used. Fix it with: chmod 600 ~/.musterward/keys/${label}`;
		case "invalid":
			return `The stored key named ${label} is not a valid key. Make a new one with mw-push init.`;
		case "unavailable":
			return "The Keychain did not answer in time.";
	}
}

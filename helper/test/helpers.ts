import { createPublicKey, verify } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Deps } from "../src/index.ts";

export type Recorded = {
	method: string;
	path: string;
	headers: Record<string, string>;
	body: string;
	verified: VerifyResult | null;
	json: Record<string, unknown> | null;
};

export type Reply = {
	status: number;
	headers?: Record<string, string>;
	body?: string;
};

export type Stub = {
	origin: string;
	requests: Recorded[];
	/** Replaces the answer for every later request. */
	respond: (fn: (r: Recorded) => Reply) => void;
	close: () => Promise<void>;
};

export type VerifyResult =
	| { ok: true }
	| { ok: false; reason: "malformed" | "stale" | "bad_signature" };

/** The bytes a base64url string spells, or null unless it is their one spelling. */
function bytesOf(text: string, length: number): Buffer | null {
	const bytes = Buffer.from(text, "base64url");
	return bytes.length === length && bytes.toString("base64url") === text
		? bytes
		: null;
}

/**
 * A receiver's check of a signed request, written from the protocol: an
 * Ed25519 signature over `<event id>.<timestamp>.<body>`, made at most 300
 * seconds from `nowMs`, the key and the signature in unpadded base64url.
 */
export function verifyRequest(input: {
	keyId: string;
	timestamp: string;
	signature: string;
	eventId: string;
	rawBody: string | Uint8Array;
	publicKeyB64: string;
	nowMs: number;
}): VerifyResult {
	const key = bytesOf(input.publicKeyB64, 32);
	const signature = bytesOf(input.signature, 64);
	if (!key || !signature || !/^[0-9]{1,15}$/.test(input.timestamp))
		return { ok: false, reason: "malformed" };
	const seconds = Math.abs(input.nowMs / 1000 - Number(input.timestamp));
	if (!(seconds <= 300)) return { ok: false, reason: "stale" };
	const signed = Buffer.concat([
		Buffer.from(`${input.eventId}.${input.timestamp}.`, "utf8"),
		typeof input.rawBody === "string"
			? Buffer.from(input.rawBody, "utf8")
			: input.rawBody,
	]);
	const publicKey = createPublicKey({
		format: "jwk",
		key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") },
	});
	return verify(null, signed, publicKey, signature)
		? { ok: true }
		: { ok: false, reason: "bad_signature" };
}

function header(req: IncomingMessage, name: string): string {
	const v = req.headers[name];
	return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
}

/**
 * A stand-in for the ingest endpoint on 127.0.0.1, in this process only. It
 * checks each signature as a receiver does (verifyRequest) and, by default,
 * answers 202 when it verifies and 401 when it does not. With `at`, an
 * origin from deadOrigin, it comes up there: the same place, back again.
 */
export async function startStub(
	publicKeyB64?: string,
	at?: string,
): Promise<Stub> {
	const requests: Recorded[] = [];
	let answer = (r: Recorded): Reply =>
		r.verified?.ok ? { status: 202 } : { status: 401 };
	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks);
			const sig = header(req, "musterward-signature");
			const rec: Recorded = {
				method: req.method ?? "",
				path: req.url ?? "",
				headers: Object.fromEntries(
					Object.keys(req.headers).map((k) => [k, header(req, k)]),
				),
				body: raw.toString("utf8"),
				verified: publicKeyB64
					? verifyRequest({
							keyId: header(req, "musterward-key"),
							timestamp: header(req, "musterward-timestamp"),
							signature: sig.startsWith("v1a=") ? sig.slice(4) : sig,
							eventId: header(req, "musterward-event-id"),
							rawBody: new Uint8Array(raw),
							publicKeyB64,
							nowMs: Date.now(),
						})
					: null,
				json: null,
			};
			try {
				rec.json = JSON.parse(rec.body) as Record<string, unknown>;
			} catch {
				rec.json = null;
			}
			requests.push(rec);
			const a = answer(rec);
			res.writeHead(a.status, {
				"Content-Type": "application/json",
				...(a.headers ?? {}),
			});
			res.end(a.body ?? "{}");
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(at ? Number(new URL(at).port) : 0, "127.0.0.1", () =>
			resolve(),
		),
	);
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		requests,
		respond: (fn) => {
			answer = fn;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** An origin on 127.0.0.1 where nothing listens, so every call fails fast. */
export async function deadOrigin(): Promise<string> {
	const s = await startStub();
	const origin = s.origin;
	await s.close();
	return origin;
}

export function tempHome(): { home: string; cleanup: () => void } {
	const home = mkdtempSync(join(tmpdir(), "mw-push-test-"));
	return {
		home,
		cleanup: () => rmSync(home, { recursive: true, force: true }),
	};
}

export type TestDeps = Deps & {
	stdout: string[];
	stderr: string[];
	sleeps: number[];
};

export function testDeps(
	home: string,
	origin: string | undefined,
	over: Partial<Deps> = {},
): TestDeps {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const sleeps: number[] = [];
	return {
		home,
		env: origin === undefined ? {} : { MW_INGEST_ORIGIN: origin },
		platform: "linux",
		now: () => Date.now(),
		sleep: async (ms: number) => {
			sleeps.push(ms);
		},
		fetch: globalThis.fetch,
		timeout: (ms: number) => AbortSignal.timeout(ms),
		out: (s: string) => stdout.push(s),
		err: (s: string) => stderr.push(s),
		runSecurity: async () => {
			throw new Error("the Keychain is not used in this test");
		},
		gitBranch: async () => null,
		gitRemote: async () => null,
		// No coding tool's hook input unless a test gives one.
		hookInput: async () => null,
		pid: process.pid,
		...over,
		stdout,
		stderr,
		sleeps,
	};
}

export function mode(path: string): number {
	return statSync(path).mode & 0o777;
}

/** Every regular file under `dir`, recursively. */
export function allFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...allFiles(p));
		else out.push(p);
	}
	return out;
}

export function read(path: string): string {
	return readFileSync(path, "utf8");
}

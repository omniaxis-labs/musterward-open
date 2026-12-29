import { type KeyObject, randomBytes, sign } from "node:crypto";

export const EVENTS_PATH = "/v1/events";
export const SIGNATURE_LABEL = "v1a=";

/** Hosts where plain http is allowed, for local development and tests. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type IngestUrl = { ok: true; url: URL } | { ok: false; problem: string };

/**
 * The one place this client sends to: MW_INGEST_ORIGIN plus /v1/events. The
 * value must be a bare origin (no path, query, fragment or credentials) on
 * https, or http on a loopback host.
 */
export function ingestUrl(origin: string | undefined): IngestUrl {
	const problem =
		"MW_INGEST_ORIGIN must be the https origin of your Musterward ingest service, with no path";
	if (!origin) return { ok: false, problem: "MW_INGEST_ORIGIN is not set" };
	let u: URL;
	try {
		u = new URL(origin);
	} catch {
		return { ok: false, problem };
	}
	const https = u.protocol === "https:";
	const loopbackHttp = u.protocol === "http:" && LOOPBACK.has(u.hostname);
	if (
		(!https && !loopbackHttp) ||
		u.username !== "" ||
		u.password !== "" ||
		u.pathname !== "/" ||
		u.search !== "" ||
		u.hash !== "" ||
		origin.includes("?") ||
		origin.includes("#")
	)
		return { ok: false, problem };
	return { ok: true, url: new URL(EVENTS_PATH, u.origin) };
}

/** A lowercase UUIDv7: 48 bits of milliseconds, then random bits. */
export function uuidv7(nowMs: number): string {
	const b = randomBytes(16);
	let ms = BigInt(Math.max(0, Math.floor(nowMs)));
	for (let i = 5; i >= 0; i--) {
		b[i] = Number(ms & 0xffn);
		ms >>= 8n;
	}
	b[6] = 0x70 | ((b[6] ?? 0) & 0x0f);
	b[8] = 0x80 | ((b[8] ?? 0) & 0x3f);
	const h = b.toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export type SignedRequest = {
	method: "POST";
	url: string;
	headers: Record<string, string>;
	body: string;
};

/**
 * Signs `${eventId}.${timestamp}.${body}` over the exact body bytes, with a
 * timestamp in unix seconds taken now, so a request built from a spooled
 * body is always fresh.
 */
export function signRequest(input: {
	url: URL;
	keyId: string;
	privateKey: KeyObject;
	eventId: string;
	body: string;
	nowMs: number;
}): SignedRequest {
	const timestamp = String(Math.floor(input.nowMs / 1000));
	const message = Buffer.concat([
		Buffer.from(`${input.eventId}.${timestamp}.`),
		Buffer.from(input.body, "utf8"),
	]);
	const signature = sign(null, message, input.privateKey).toString("base64url");
	return {
		method: "POST",
		url: input.url.href,
		headers: {
			"Content-Type": "application/json",
			"Musterward-Key": input.keyId,
			"Musterward-Timestamp": timestamp,
			"Musterward-Event-Id": input.eventId,
			"Musterward-Signature": `${SIGNATURE_LABEL}${signature}`,
		},
		body: input.body,
	};
}

export const DIRECTIVE_PATH = "/v1/directive";

export type SignedQuestion = {
	method: "GET";
	url: string;
	headers: Record<string, string>;
};

/**
 * Signs a GET to /v1/directive for one workstream. The signed message is
 * `${requestId}.${timestamp}.GET /v1/directive?workstream=<slug>`: the path
 * and query exactly as sent, so the answer cannot be replayed for another
 * workstream. `origin` is the URL ingestUrl returned (only its origin is
 * used), so a question goes nowhere but MW_INGEST_ORIGIN.
 */
export function signDirective(input: {
	origin: URL;
	keyId: string;
	privateKey: KeyObject;
	slug: string;
	/** The normalised repository the agent works in, when known. */
	repository?: string | null;
	nowMs: number;
}): SignedQuestion {
	const url = new URL(DIRECTIVE_PATH, input.origin.origin);
	url.searchParams.set("workstream", input.slug);
	if (input.repository) url.searchParams.set("repository", input.repository);
	const requestId = uuidv7(input.nowMs);
	const timestamp = String(Math.floor(input.nowMs / 1000));
	const message = Buffer.from(
		`${requestId}.${timestamp}.GET ${url.pathname}${url.search}`,
		"utf8",
	);
	const signature = sign(null, message, input.privateKey).toString("base64url");
	return {
		method: "GET",
		url: url.href,
		headers: {
			"Musterward-Key": input.keyId,
			"Musterward-Timestamp": timestamp,
			"Musterward-Event-Id": requestId,
			"Musterward-Signature": `${SIGNATURE_LABEL}${signature}`,
		},
	};
}

export const QUESTIONS_PATH = "/v1/questions/";

/**
 * Signs a GET to /v1/questions/<id>, exactly as a directive is
 * signed: `${requestId}.${timestamp}.GET /v1/questions/<id>`, with no
 * query, so the signed read cannot be replayed for another question.
 */
export function signQuestionRead(input: {
	origin: URL;
	keyId: string;
	privateKey: KeyObject;
	questionId: string;
	nowMs: number;
}): SignedQuestion {
	const url = new URL(
		`${QUESTIONS_PATH}${encodeURIComponent(input.questionId)}`,
		input.origin.origin,
	);
	const requestId = uuidv7(input.nowMs);
	const timestamp = String(Math.floor(input.nowMs / 1000));
	const message = Buffer.from(
		`${requestId}.${timestamp}.GET ${url.pathname}`,
		"utf8",
	);
	const signature = sign(null, message, input.privateKey).toString("base64url");
	return {
		method: "GET",
		url: url.href,
		headers: {
			"Musterward-Key": input.keyId,
			"Musterward-Timestamp": timestamp,
			"Musterward-Event-Id": requestId,
			"Musterward-Signature": `${SIGNATURE_LABEL}${signature}`,
		},
	};
}

export const MERGES_PATH = "/v1/merges/";
/** What `mw-push merges` reads: the unrecorded ones, or those from before watching began. */
export type MergesView = "unrecorded" | "before-cutover";

/**
 * Signs a GET to /v1/merges/<view>, exactly as a question read is
 * signed: `${requestId}.${timestamp}.GET /v1/merges/<view>`, with no query.
 */
export function signMergesRead(input: {
	origin: URL;
	keyId: string;
	privateKey: KeyObject;
	view: MergesView;
	nowMs: number;
}): SignedQuestion {
	const url = new URL(`${MERGES_PATH}${input.view}`, input.origin.origin);
	const requestId = uuidv7(input.nowMs);
	const timestamp = String(Math.floor(input.nowMs / 1000));
	const message = Buffer.from(
		`${requestId}.${timestamp}.GET ${url.pathname}`,
		"utf8",
	);
	const signature = sign(null, message, input.privateKey).toString("base64url");
	return {
		method: "GET",
		url: url.href,
		headers: {
			"Musterward-Key": input.keyId,
			"Musterward-Timestamp": timestamp,
			"Musterward-Event-Id": requestId,
			"Musterward-Signature": `${SIGNATURE_LABEL}${signature}`,
		},
	};
}

/** The request exactly as it would be sent, for --dry-run. */
export function formatRequest(r: SignedRequest): string {
	return [
		`${r.method} ${r.url}`,
		...Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`),
		"",
		r.body,
	].join("\n");
}

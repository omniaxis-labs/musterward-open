import type { KeyObject } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { renderBoard } from "./board.ts";
import { parseEvent } from "./schema.ts";
import { findSecret } from "./secrets.ts";
import type { EventStore } from "./store.ts";
import { checkSignature, publicKeyFromRaw } from "./verify.ts";

/**
 * The reference receiver: single team, for hobby use. It accepts protocol v1
 * events at POST /v1/events from computers whose public keys you list, keeps
 * them in a file, and shows the latest state of each workstream at GET /.
 * It has no accounts, no roles, no question routing and no background jobs.
 *
 * Every request must name an allowed host in its Host header (421 if not):
 * loopback names by default, plus any you add. This stops a web page from
 * reading the board through DNS rebinding.
 *
 * POST /v1/events answers, in order, and stops at the first refusal:
 *   429  (with Retry-After) this address sent too many requests this minute (counted first, so
 *        failed attempts count too; requests from this computer are not
 *        counted unless trustProxy names the client behind a local proxy)
 *   413  body over 16 KB
 *   415  not application/json
 *   401  missing or unknown key, bad or stale signature
 *   429  the key sent more than its hourly allowance (counted once the
 *        signature verifies, before the body is read as JSON, so refused
 *        events count; never before, or a stranger who knows a key id could
 *        use up its allowance)
 *   400  body is not JSON
 *   422  header event id differs from the body's, schema refused, or a value
 *        looks like a credential
 *   409  the event id was already stored with a different body
 *   202  stored, or the same event again (a retry)
 * Error bodies are a fixed reason; they never repeat a value that was sent.
 * A 422 also names the field at fault.
 */

export const MAX_BODY_BYTES = 16 * 1024;
export const DEFAULT_EVENTS_PER_HOUR = 600;

export type ReceiverOptions = {
	/** Key id to raw Ed25519 public key, base64url. */
	keys: Record<string, string>;
	store: EventStore;
	now?: () => number;
	eventsPerHour?: number;
	requestsPerMinutePerAddress?: number;
	/**
	 * Set when a proxy on this computer forwards the requests: the client's
	 * address is then the last entry of X-Forwarded-For (the one the proxy
	 * added). Never set it when the receiver is reachable directly.
	 */
	trustProxy?: boolean;
	/**
	 * Host names (without port) this receiver answers to, besides localhost,
	 * 127.0.0.1 and [::1]: the name it is reached by behind your proxy.
	 */
	publicHosts?: readonly string[];
};

export const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"] as const;
export const DEFAULT_REQUESTS_PER_MINUTE_PER_ADDRESS = 120;

const LOOPBACK_ADDRESS = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;

/**
 * The address the per-address limit counts, or null when it does not apply.
 * A request from this computer is not limited by address, because behind a
 * proxy every request would share the proxy's address and one stranger could
 * shut every sender out; with `trustProxy`, the proxy's last
 * X-Forwarded-For entry is the client and is limited.
 */
export function limitedAddress(
	remote: string | undefined,
	forwardedFor: string | undefined,
	trustProxy: boolean,
): string | null {
	const r = remote ?? "";
	if (!LOOPBACK_ADDRESS.test(r)) return r || "unknown";
	if (!trustProxy) return null;
	const last = (forwardedFor ?? "").split(",").at(-1)?.trim() ?? "";
	return last === "" || LOOPBACK_ADDRESS.test(last) ? null : last;
}

/** The host name in a Host header, lowercase and without its port, or null. */
export function hostName(value: string): string | null {
	const v = value.trim().toLowerCase();
	const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/.exec(v);
	return m?.[1] ?? null;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

function reply(res: ServerResponse, status: number, body: object): void {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	res.end(text);
}

/** 429, saying when the allowance that ran out starts again. */
function tryLater(res: ServerResponse, nowMs: number, windowMs: number): void {
	const left = windowMs - (nowMs % windowMs);
	res.setHeader("Retry-After", String(Math.ceil(left / 1000)));
	reply(res, 429, { error: "rate_limited" });
}

function readCapped(
	req: IncomingMessage,
	cap: number,
): Promise<Buffer | "too_large"> {
	return new Promise((resolve, reject) => {
		const declared = Number(req.headers["content-length"] ?? "0");
		if (Number.isFinite(declared) && declared > cap) {
			req.resume();
			resolve("too_large");
			return;
		}
		const parts: Buffer[] = [];
		let size = 0;
		let over = false;
		req.on("data", (chunk: Buffer) => {
			if (over) return;
			size += chunk.length;
			if (size > cap) {
				over = true;
				parts.length = 0;
				return;
			}
			parts.push(chunk);
		});
		req.on("end", () => resolve(over ? "too_large" : Buffer.concat(parts)));
		req.on("error", reject);
	});
}

function header(req: IncomingMessage, name: string): string {
	const v = req.headers[name];
	return typeof v === "string" ? v : "";
}

export function createReceiver(options: ReceiverOptions): Handler {
	const now = options.now ?? Date.now;
	const perHour = options.eventsPerHour ?? DEFAULT_EVENTS_PER_HOUR;
	const keys = new Map<string, KeyObject>();
	for (const [id, raw] of Object.entries(options.keys)) {
		const key = publicKeyFromRaw(raw);
		if (!key)
			throw new Error(
				`The public key for "${id}" is not 32 bytes of base64url.`,
			);
		keys.set(id, key);
	}
	const usage = new Map<string, { hour: number; count: number }>();

	const hosts = new Set<string>([
		...LOOPBACK_HOSTS,
		...(options.publicHosts ?? []).map((h) => h.trim().toLowerCase()),
	]);
	const perAddress =
		options.requestsPerMinutePerAddress ??
		DEFAULT_REQUESTS_PER_MINUTE_PER_ADDRESS;
	const addresses = new Map<string, { minute: number; count: number }>();
	const addressOver = (address: string, nowMs: number): boolean => {
		const minute = Math.floor(nowMs / 60_000);
		const u = addresses.get(address);
		if (!u || u.minute !== minute) {
			if (addresses.size > 10_000) addresses.clear();
			addresses.set(address, { minute, count: 1 });
			return false;
		}
		u.count++;
		return u.count > perAddress;
	};

	const overAllowance = (keyId: string, nowMs: number): boolean => {
		const hour = Math.floor(nowMs / 3_600_000);
		const u = usage.get(keyId);
		if (!u || u.hour !== hour) {
			usage.set(keyId, { hour, count: 1 });
			return false;
		}
		u.count++;
		return u.count > perHour;
	};

	const postEvent = async (req: IncomingMessage, res: ServerResponse) => {
		const address = limitedAddress(
			req.socket.remoteAddress,
			header(req, "x-forwarded-for"),
			options.trustProxy ?? false,
		);
		const arrived = now();
		if (address !== null && addressOver(address, arrived))
			return tryLater(res, arrived, 60_000);
		const body = await readCapped(req, MAX_BODY_BYTES);
		if (body === "too_large") return reply(res, 413, { error: "too_large" });
		const type = header(req, "content-type")
			.split(";")[0]
			?.trim()
			.toLowerCase();
		if (type !== "application/json")
			return reply(res, 415, { error: "unsupported_media_type" });
		const keyId = header(req, "musterward-key");
		const key = keys.get(keyId);
		if (!key) return reply(res, 401, { error: "unauthorised" });
		const eventId = header(req, "musterward-event-id");
		const nowMs = now();
		const check = checkSignature({
			key,
			eventId,
			timestamp: header(req, "musterward-timestamp"),
			signatureHeader: header(req, "musterward-signature"),
			body,
			nowMs,
		});
		if (!check.ok) return reply(res, 401, { error: "unauthorised" });
		if (overAllowance(keyId, nowMs)) return tryLater(res, nowMs, 3_600_000);
		let json: unknown;
		try {
			json = JSON.parse(body.toString("utf8"));
		} catch {
			return reply(res, 400, { error: "not_json" });
		}
		const parsed = parseEvent(json, nowMs);
		if (!parsed.ok)
			return reply(res, 422, { error: "invalid_event", path: parsed.path });
		if (parsed.event.event_id !== eventId)
			return reply(res, 422, { error: "event_id_mismatch" });
		if (findSecret(parsed.event))
			return reply(res, 422, { error: "secret_refused" });
		const outcome = options.store.put(keyId, body, parsed.event, nowMs);
		if (outcome === "conflict") return reply(res, 409, { error: "conflict" });
		return reply(res, 202, {
			accepted: true,
			duplicate: outcome === "duplicate",
		});
	};

	return (req, res) => {
		const host = hostName(header(req, "host"));
		if (!host || !hosts.has(host))
			return reply(res, 421, { error: "host_not_allowed" });
		const path = (req.url ?? "/").split("?")[0];
		if (path === "/v1/events") {
			if (req.method !== "POST") {
				res.setHeader("Allow", "POST");
				return reply(res, 405, { error: "method_not_allowed" });
			}
			postEvent(req, res).catch(() => {
				if (!res.headersSent) reply(res, 500, { error: "internal" });
				else res.end();
			});
			return;
		}
		if (path === "/healthz" && req.method === "GET")
			return reply(res, 200, { ok: true });
		if (path === "/" && req.method === "GET") {
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy":
					"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
				"Referrer-Policy": "no-referrer",
			});
			res.end(renderBoard(options.store.all()));
			return;
		}
		return reply(res, 404, { error: "not_found" });
	};
}

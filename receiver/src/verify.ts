import { createPublicKey, type KeyObject, verify } from "node:crypto";

/**
 * Signature check for protocol v1. A sender signs the bytes
 * `${eventId}.${timestamp}.${body}` with its Ed25519 key and sends:
 *
 *   Musterward-Key:        the key's id
 *   Musterward-Timestamp:  unix seconds
 *   Musterward-Event-Id:   the event's id (equal to the body's event_id)
 *   Musterward-Signature:  "v1a=" then the 64-byte signature, base64url
 *
 * The timestamp must be within five minutes of this receiver's clock.
 */

export const SIGNATURE_PREFIX = "v1a=";
export const CLOCK_TOLERANCE_SECONDS = 300;

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const B64URL = /^[A-Za-z0-9_-]+$/;

/** Base64url bytes, only when the text is their one canonical spelling. */
export function strictBase64url(text: string): Buffer | null {
	if (!B64URL.test(text)) return null;
	const bytes = Buffer.from(text, "base64url");
	return bytes.toString("base64url") === text ? bytes : null;
}

/** A public key from its raw 32 bytes in base64url, or null. */
export function publicKeyFromRaw(b64url: string): KeyObject | null {
	const raw = strictBase64url(b64url);
	if (raw?.length !== 32) return null;
	try {
		return createPublicKey({
			key: Buffer.concat([SPKI_ED25519_PREFIX, raw]),
			format: "der",
			type: "spki",
		});
	} catch {
		return null;
	}
}

export type SignatureCheck =
	| { ok: true }
	| { ok: false; reason: "malformed" | "stale" | "bad_signature" };

export function checkSignature(input: {
	key: KeyObject;
	eventId: string;
	timestamp: string;
	signatureHeader: string;
	body: Buffer;
	nowMs: number;
}): SignatureCheck {
	if (!/^\d{1,15}$/.test(input.timestamp))
		return { ok: false, reason: "malformed" };
	if (!input.signatureHeader.startsWith(SIGNATURE_PREFIX))
		return { ok: false, reason: "malformed" };
	const sig = strictBase64url(
		input.signatureHeader.slice(SIGNATURE_PREFIX.length),
	);
	if (sig?.length !== 64) return { ok: false, reason: "malformed" };
	const skew = Math.abs(input.nowMs / 1000 - Number(input.timestamp));
	if (!Number.isFinite(skew) || skew > CLOCK_TOLERANCE_SECONDS)
		return { ok: false, reason: "stale" };
	const signed = Buffer.concat([
		Buffer.from(`${input.eventId}.${input.timestamp}.`, "utf8"),
		input.body,
	]);
	return verify(null, signed, input.key, sig)
		? { ok: true }
		: { ok: false, reason: "bad_signature" };
}

import {
	createPrivateKey,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
} from "node:crypto";

/**
 * Protocol v1 on the wire, written from protocol/README.md section 1 and
 * kept apart from the reference receiver's own code, so that a mistake there
 * is not repeated here.
 */

/** A lowercase UUIDv7 for a moment. */
export function uuidv7(ms: number): string {
	const b = randomBytes(16);
	b.writeUIntBE(ms, 0, 6);
	b[6] = 0x70 | ((b[6] ?? 0) & 0x0f);
	b[8] = 0x80 | ((b[8] ?? 0) & 0x3f);
	const h = b.toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A new key: the private half as JWK, the public half as the protocol spells it. */
export function newKey(): { privateJwk: object; publicKey: string } {
	const pair = generateKeyPairSync("ed25519");
	const jwk = pair.privateKey.export({ format: "jwk" });
	return { privateJwk: jwk, publicKey: String(jwk.x) };
}

export function privateKeyFrom(jwk: unknown): KeyObject | null {
	try {
		const key = createPrivateKey({ key: jwk as never, format: "jwk" });
		return key.asymmetricKeyType === "ed25519" ? key : null;
	} catch {
		return null;
	}
}

/** `v1a=` and the signature over `<event id>.<timestamp>.<body>`. */
export function signature(
	key: KeyObject,
	eventId: string,
	timestamp: string,
	body: string,
): string {
	const signed = Buffer.from(`${eventId}.${timestamp}.${body}`, "utf8");
	return `v1a=${sign(null, signed, key).toString("base64url")}`;
}

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createReceiver } from "./server.ts";
import { JsonlStore } from "./store.ts";

/**
 * Starts the receiver from the environment:
 *   RECEIVER_KEYS_FILE  JSON file: { "<key id>": "<raw Ed25519 public key, base64url>" }
 *   RECEIVER_DATA_FILE  where events are kept (default ./events.jsonl)
 *   RECEIVER_HOST       address to listen on (default 127.0.0.1, this computer only)
 *   RECEIVER_PORT       port (default 8080)
 *   RECEIVER_PUBLIC_HOST  host names it is reached by, comma separated, besides
 *                       localhost, 127.0.0.1 and [::1] (Host header check)
 *   RECEIVER_TRUST_PROXY  "on" when a proxy on this computer forwards requests:
 *                       the per-address limit then counts X-Forwarded-For's last entry
 * It speaks plain HTTP: put it behind a TLS proxy before exposing it.
 */

const keysFile = process.env.RECEIVER_KEYS_FILE;
if (!keysFile) {
	console.error(
		"Set RECEIVER_KEYS_FILE to a JSON file of key ids and public keys.",
	);
	process.exit(2);
}
const keys = JSON.parse(readFileSync(keysFile, "utf8")) as Record<
	string,
	string
>;
const store = new JsonlStore(process.env.RECEIVER_DATA_FILE ?? "events.jsonl");
const host = process.env.RECEIVER_HOST ?? "127.0.0.1";
const port = Number(process.env.RECEIVER_PORT ?? "8080");

const publicHosts = (process.env.RECEIVER_PUBLIC_HOST ?? "")
	.split(",")
	.map((h) => h.trim())
	.filter((h) => h !== "");

const server = createServer(
	createReceiver({
		keys,
		store,
		publicHosts,
		trustProxy: process.env.RECEIVER_TRUST_PROXY === "on",
	}),
);
server.requestTimeout = 10_000;
server.headersTimeout = 5_000;
server.listen(port, host, () => {
	console.log(`Reference receiver listening on http://${host}:${port}`);
});

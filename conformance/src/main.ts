import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { publicKeyFromRaw } from "../../receiver/src/verify.ts";
import { eventsUrl, sendTo, testReceiver } from "./receiver.ts";
import { asJson, asText, EXIT, type Result, verdict } from "./report.ts";
import { testSender } from "./sender.ts";
import { newKey, privateKeyFrom } from "./wire.ts";

/**
 * The conformance kit's commands. Exit 0 when it conforms, 1 when it does
 * not, 2 when the command itself is wrong, 3 when it could not be judged.
 */

const USAGE = `node src/main.ts key <file>
    makes a key for the kit, keeps it in <file> and prints the public half

node src/main.ts receiver <origin> --key <file> --key-id <id> [--json]
    tests a receiver that lists that public key under <id>

node src/main.ts sender --public-key <key> --key-id <id> [--timeout <seconds>] [--json] -- <command...>
    runs your sender against the reference receiver on this computer
    ({origin} in the command, or CONFORMANCE_ORIGIN, is the address to send to)`;

function misuse(text: string): never {
	console.error(`${text}\n\n${USAGE}`);
	process.exit(2);
}

function report(side: string, results: Result[], json: boolean): never {
	console.log(json ? asJson(side, results) : asText(side, results));
	process.exit(EXIT[verdict(results)]);
}

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const own = split === -1 ? argv : argv.slice(0, split);
const command = split === -1 ? [] : argv.slice(split + 1);

function read() {
	try {
		return parseArgs({
			args: own,
			allowPositionals: true,
			options: {
				key: { type: "string" },
				"key-id": { type: "string" },
				"public-key": { type: "string" },
				timeout: { type: "string" },
				json: { type: "boolean", default: false },
			},
		});
	} catch (e) {
		return misuse(e instanceof Error ? e.message : "Unknown option");
	}
}
const { values, positionals } = read();
const [side, target, ...more] = positionals;
if (more.length > 0) misuse("Too many words.");
const keyId = values["key-id"] ?? "";

if (side === "key") {
	if (!target) misuse("Say which file to keep the key in.");
	const k = newKey();
	try {
		// Never over a file that is already there.
		writeFileSync(target, `${JSON.stringify(k.privateJwk)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
	} catch {
		misuse("That file could not be made. It must not exist yet.");
	}
	console.log(k.publicKey);
} else if (side === "receiver") {
	const url = eventsUrl(target ?? "");
	if (typeof url === "string") misuse(url);
	if (!keyId || !values.key) misuse("Give --key and --key-id.");
	let jwk: unknown;
	try {
		jwk = JSON.parse(readFileSync(values.key, "utf8"));
	} catch {
		misuse("The key file could not be read.");
	}
	const key = privateKeyFrom(jwk);
	if (!key) misuse("The key file does not hold a key made by this kit.");
	report(
		"receiver",
		await testReceiver({
			send: sendTo(url),
			keyId,
			key,
			wait: (ms) => {
				console.error(
					`The receiver says to try later. Waiting ${Math.ceil(ms / 1000)} seconds.`,
				);
				return new Promise((r) => setTimeout(r, ms));
			},
		}),
		values.json,
	);
} else if (side === "sender") {
	const publicKey = values["public-key"] ?? "";
	if (!keyId || !publicKeyFromRaw(publicKey))
		misuse("Give --key-id, and --public-key as the protocol spells it.");
	if (target || command.length === 0)
		misuse("Put your sender's command after --.");
	const seconds = values.timeout ?? "120";
	if (!/^[1-9]\d{0,3}$/.test(seconds))
		misuse("--timeout is a number of seconds, for each of the two runs.");
	report(
		"sender",
		await testSender({
			command,
			keyId,
			publicKey,
			timeoutMs: Number(seconds) * 1000,
		}),
		values.json,
	);
} else misuse("Say what to test: receiver or sender.");

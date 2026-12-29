import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	createReadStream,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createReceiver } from "../../receiver/src/server.ts";
import { MemoryStore } from "../../receiver/src/store.ts";
import { CASES } from "../src/cases.ts";
import {
	eventsUrl,
	retryAfterMs,
	sendTo,
	testReceiver,
} from "../src/receiver.ts";
import { type Result, verdict } from "../src/report.ts";
import { testSender } from "../src/sender.ts";
import { newKey, privateKeyFrom } from "../src/wire.ts";

/**
 * A kit is only worth having if it catches what is wrong. So beside the
 * reference receiver, which passes, each test here gives the kit a receiver
 * or a sender with one fault, and expects that fault to be named.
 */

const made = newKey();
const key = privateKeyFrom(made.privateJwk);
assert.ok(key);

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function listening(handler: Handler): Promise<[string, () => void]> {
	const server: Server = createServer(handler);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return [
		origin,
		() => {
			server.closeAllConnections();
			server.close();
		},
	];
}

const reference = (now = Date.now) =>
	createReceiver({
		keys: { kit: made.publicKey },
		store: new MemoryStore(),
		now,
	});

async function tested(
	handler: Handler,
	o: { now?: () => number; wait?: (ms: number) => Promise<void> } = {},
): Promise<Result[]> {
	const [origin, close] = await listening(handler);
	try {
		const url = eventsUrl(origin);
		assert.ok(url instanceof URL);
		assert.ok(key);
		return await testReceiver({
			send: sendTo(url),
			keyId: "kit",
			key,
			wait: async () => {},
			...o,
		});
	} finally {
		close();
	}
}

const failed = (r: Result[]) =>
	r.filter((x) => x.outcome === "fail").map((x) => x.id);
const unjudged = (r: Result[]) =>
	r.filter((x) => x.outcome === "unjudged").map((x) => x.id);
const conforms = (r: Result[]) => verdict(r) === "pass";

/** The reference receiver, with its answer changed. */
const answering = (
	change: (
		status: number,
		text: string,
		sent: { headers: IncomingMessage["headers"]; body: string },
	) => [status: number, text: string, headers?: Record<string, string>],
): Handler =>
	(() => {
		const inner = reference();
		return (req, res) => {
			const parts: Buffer[] = [];
			req.on("data", (c: Buffer) => parts.push(c));
			const end = res.end.bind(res);
			const head = res.writeHead.bind(res);
			let status = 200;
			res.writeHead = ((s: number) => {
				status = s;
				return res;
			}) as typeof res.writeHead;
			res.end = ((text?: unknown) => {
				const [s, t, extra] = change(status, String(text ?? ""), {
					headers: req.headers,
					body: Buffer.concat(parts).toString("utf8"),
				});
				head(s, { "Content-Type": "application/json", ...extra });
				return end(t);
			}) as typeof res.end;
			inner(req, res);
		};
	})();

describe("testing a receiver", () => {
	it("passes the reference receiver on every check", async () => {
		const r = await tested(reference());
		assert.deepEqual(failed(r), []);
		assert.equal(r.length, CASES.length);
		assert.ok(conforms(r));
	});

	it("gives every case a name of its own", () => {
		const ids = CASES.map((c) => c.id);
		assert.equal(new Set(ids).size, ids.length);
	});

	it("fails a receiver that takes anything", async () => {
		const r = await tested((req, res) => {
			req.resume();
			req.on("end", () => {
				res.writeHead(202);
				res.end("{}");
			});
		});
		assert.ok(!conforms(r));
		// Everything it should have refused, and nothing it should have taken.
		assert.deepEqual(
			failed(r),
			CASES.filter((c) => !c.want.includes(202)).map((c) => c.id),
		);
	});

	it("fails a receiver that refuses everything", async () => {
		for (const status of [400, 401, 500]) {
			const r = await tested((req, res) => {
				req.resume();
				req.on("end", () => {
					res.writeHead(status);
					res.end("{}");
				});
			});
			assert.ok(!conforms(r), String(status));
			assert.ok(failed(r).includes("accepts a signed event"));
		}
	});

	const faults: [string, Handler, string[]][] = [
		[
			"takes old and early timestamps",
			answering((s, t, sent) => {
				const skew = Math.abs(
					Date.now() / 1000 - Number(sent.headers["musterward-timestamp"]),
				);
				return s === 401 && skew > 300 ? [202, "{}"] : [s, t];
			}),
			[
				"refuses a timestamp 360 seconds old",
				"refuses a timestamp 360 seconds ahead",
			],
		],
		[
			"stores a second body under one event id",
			answering((s, t) => (s === 409 ? [202, "{}"] : [s, t])),
			["refuses a stored event id with a different body"],
		],
		[
			"does not know a repeat",
			answering((s, t) =>
				t.includes('"duplicate":true') ? [409, "{}"] : [s, t],
			),
			["accepts the same event again"],
		],
		[
			"repeats what it refused",
			answering((s, t, sent) => (s === 422 ? [s, sent.body] : [s, t])),
			["does not repeat a credential in its answer"],
		],
		[
			"calls a wrong event a wrong key",
			answering((s, t) => (s === 422 ? [401, t] : [s, t])),
			[],
		],
		[
			"takes the other base64 alphabet",
			answering((s, t, sent) =>
				/[+/]/.test(String(sent.headers["musterward-signature"]))
					? [202, "{}"]
					: [s, t],
			),
			["refuses a signature in the other base64 alphabet"],
		],
		[
			"has no limit on a body's size",
			answering((s, t) => (s === 413 ? [202, "{}"] : [s, t])),
			["refuses a body one byte over 16 KB"],
		],
		[
			"takes only small bodies",
			answering((s, t, sent) =>
				s === 202 && sent.body.length > 5000 ? [413, "{}"] : [s, t],
			),
			["accepts a body of exactly 16 KB"],
		],
		[
			"repeats a credential in a header",
			answering((s, t, sent) =>
				t.includes("secret_refused")
					? [s, t, { "X-Refused": JSON.parse(sent.body).data.note }]
					: [s, t],
			),
			["does not repeat a credential in its answer"],
		],
		[
			"does not know withdrawals or context",
			answering((s, t, sent) =>
				/agent\.question_(withdrawn|context)/.test(sent.body)
					? [422, "{}"]
					: [s, t],
			),
			[
				"understands a withdrawal: answered_at_computer",
				"understands a withdrawal: no_longer_needed",
				"understands the context for a request",
			],
		],
		[
			"does not normalise text before counting it",
			answering((s, t, sent) =>
				sent.body.includes("\ufb01") ? [202, "{}"] : [s, t],
			),
			["refuses a session of 121 characters once normalised"],
		],
	];
	it("names the fault when a receiver takes any one thing it should refuse", async () => {
		// The reference receiver names the field it refused. For each one it
		// names, take that alone: every case about it, and no other, must fail.
		const paths = new Map<string, number>();
		const pathOf = (text: string) => /"path":"([^"]+)"/.exec(text)?.[1];
		await tested(
			answering((s, t) => {
				const path = pathOf(t);
				if (path) paths.set(path, (paths.get(path) ?? 0) + 1);
				return [s, t];
			}),
		);
		assert.ok(paths.size >= 40, String(paths.size));
		for (const [path, cases] of paths) {
			const r = await tested(
				answering((s, t) => (pathOf(t) === path ? [202, "{}"] : [s, t])),
			);
			assert.equal(failed(r).length, cases, `${path}: ${failed(r).join("; ")}`);
			assert.equal(verdict(r), "fail");
		}
	});

	it("has the cases it is known to have, so that none is lost unseen", () => {
		const listed = readFileSync(new URL("cases.txt", import.meta.url), "utf8");
		assert.deepEqual(
			CASES.map((c) => `${c.level} ${c.id}`),
			listed.trim().split("\n"),
		);
	});
	for (const [name, handler, want] of faults)
		it(`names the fault when a receiver ${name}`, async () => {
			const r = await tested(handler);
			assert.ok(!conforms(r));
			for (const id of want) assert.ok(failed(r).includes(id), id);
			if (want.length > 0) assert.deepEqual(failed(r), want);
		});

	it("only warns when a receiver takes a credential, which it SHOULD refuse", async () => {
		const r = await tested(
			answering((s, t) =>
				t.includes("secret_refused") ? [202, "{}"] : [s, t],
			),
		);
		assert.deepEqual(failed(r), ["refuses an event with a credential in it"]);
		assert.ok(conforms(r));
	});

	it("allows what the protocol leaves open", async () => {
		const r = await tested(
			answering((s, t, sent) =>
				s === 409
					? [422, "{}"]
					: /agent\.question_(withdrawn|context)/.test(sent.body) && s === 202
						? [404, "{}"]
						: [s, t],
			),
		);
		assert.deepEqual(failed(r), []);
		assert.ok(conforms(r));
	});

	it("waits when told to, and makes each request anew after it", async () => {
		// The clock moves only while the kit waits, by 90 seconds each time.
		let clock = Date.now();
		let n = 0;
		const waits: number[] = [];
		const inner = reference(() => clock);
		const r = await tested(
			(req, res) => {
				if (++n % 5 === 1) {
					req.resume();
					res.writeHead(429, { "Retry-After": "90" });
					res.end();
				} else inner(req, res);
			},
			{
				now: () => clock,
				wait: async (ms) => {
					waits.push(ms);
					clock += ms;
				},
			},
		);
		assert.deepEqual(failed(r), []);
		assert.deepEqual(unjudged(r), []);
		assert.ok(waits.length > 10 && waits.every((ms) => ms === 90_000));
	});

	it("reads Retry-After as seconds or as a date", () => {
		const now = Date.UTC(2026, 0, 1);
		assert.equal(retryAfterMs("7", now), 7000);
		assert.equal(
			retryAfterMs(new Date(now + 30_000).toUTCString(), now),
			30_000,
		);
		assert.equal(retryAfterMs(new Date(now - 5000).toUTCString(), now), 0);
		assert.equal(retryAfterMs(null, now), 60_000);
		assert.equal(retryAfterMs("soon", now), 60_000);
	});

	it("says a receiver that is busy or away could not be judged", async () => {
		const busy = await tested((req, res) => {
			req.resume();
			res.writeHead(503);
			res.end();
		});
		assert.equal(unjudged(busy).length, CASES.length);
		assert.equal(verdict(busy), "unjudged");
		// And does not go on asking for hours.
		assert.match(busy.at(-1)?.got ?? "", /not tried/);
		const gone = await tested((req) => {
			req.socket.destroy();
		});
		assert.equal(verdict(gone), "unjudged");
	});

	it("does not follow a redirect with a signed request", async () => {
		let reached = 0;
		const [elsewhere, close] = await listening((req, res) => {
			reached++;
			req.resume();
			res.writeHead(202);
			res.end();
		});
		try {
			const r = await tested((req, res) => {
				req.resume();
				res.writeHead(307, { Location: `${elsewhere}/v1/events` });
				res.end();
			});
			assert.equal(failed(r).length, CASES.length);
			assert.equal(reached, 0);
		} finally {
			close();
		}
	});

	it("sends over plain HTTP only to this computer", () => {
		assert.ok(eventsUrl("http://localhost:8080") instanceof URL);
		assert.ok(eventsUrl("https://receiver.example.test") instanceof URL);
		for (const bad of [
			"http://receiver.example.test",
			"https://receiver.example.test/path",
			"https://user@receiver.example.test",
			"ftp://localhost",
			"localhost",
			"",
		])
			assert.equal(typeof eventsUrl(bad), "string", bad);
	});
});

describe("testing a sender", () => {
	const OWN_ID = "gives each event an id of its own";
	const KEEPS = "keeps an event it could not deliver, and sends it later";
	const ALLOWED =
		"sends only events the protocol allows, with no credential in them";
	const SIGNS = "signs with the key it was given";
	let dir = "";
	before(() => {
		dir = mkdtempSync(join(tmpdir(), "conformance-"));
		writeFileSync(join(dir, "key.json"), JSON.stringify(made.privateJwk));
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	const kit = fileURLToPath(new URL("../src", import.meta.url));
	/** A small sender; `fault` is put in just before it sends. */
	const sender = (fault = ""): string[] => {
		const file = join(dir, `sender-${Math.random().toString(36).slice(2)}.mjs`);
		writeFileSync(
			file,
			`import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { event } from ${JSON.stringify(`file://${kit}/cases.ts`)};
import { privateKeyFrom, signature } from ${JSON.stringify(`file://${kit}/wire.ts`)};
let key = privateKeyFrom(JSON.parse(readFileSync(${JSON.stringify(join(dir, "key.json"))}, "utf8")));
const queue = ${JSON.stringify(`${file}.queue`)};
let path = "/v1/events";
let keep = true;
let stay = false;
const e = event(Date.now());
${fault}
const events = existsSync(queue) ? JSON.parse(readFileSync(queue, "utf8")) : [];
rmSync(queue, { force: true });
events.push(e);
const left = [];
for (const x of events) {
	const body = JSON.stringify(x);
	const ts = String(Math.floor(Date.now() / 1000));
	let r;
	do r = await fetch(process.env.CONFORMANCE_ORIGIN + path, { method: "POST", body, headers: {
		"Content-Type": "application/json", "Musterward-Key": "laptop", "Musterward-Timestamp": ts,
		"Musterward-Event-Id": x.event_id, "Musterward-Signature": signature(key, x.event_id, ts, body) } });
	while (r.status === 503 && stay);
	if (r.status === 503 && keep) left.push(x);
}
if (left.length > 0) writeFileSync(queue, JSON.stringify(left));
`,
		);
		return [process.execPath, file];
	};
	const test = (command: string[], timeoutMs = 20_000) =>
		testSender({
			command,
			keyId: "laptop",
			publicKey: made.publicKey,
			timeoutMs,
		});

	it("passes a sender that keeps to the protocol", async () => {
		const r = await test(sender());
		assert.deepEqual(failed(r), []);
		assert.ok(conforms(r));
	});

	it("passes a sender that waits and tries again itself", async () => {
		assert.deepEqual(failed(await test(sender("stay = true;"))), []);
	});

	it("does not judge other requests, or how many events there are", async () => {
		const r = await test(
			sender(`await fetch(process.env.CONFORMANCE_ORIGIN + "/v1/directive");
stay = true;
const many = Array.from({ length: 650 }, () => event(Date.now()));
writeFileSync(queue, JSON.stringify(many));`),
			60_000,
		);
		assert.deepEqual(failed(r), []);
		assert.ok(conforms(r));
	});

	it("says a sender that posts no event could not be judged", async () => {
		const r = await test(sender(`path = "/events";`));
		assert.deepEqual(failed(r), []);
		assert.equal(verdict(r), "unjudged");
	});

	it("judges what is sent while the receiver is away too", async () => {
		const r = await test(
			sender(
				`if (!existsSync(queue + ".ran")) { e.extra = 1; keep = false; writeFileSync(queue + ".ran", ""); }`,
			),
		);
		assert.deepEqual(failed(r), [ALLOWED, KEEPS]);
	});

	it("only warns about a sender that forgets what it could not deliver", async () => {
		const r = await test(sender("keep = false;"));
		assert.deepEqual(failed(r), [KEEPS]);
		assert.ok(conforms(r));
	});

	for (const [name, fault, want] of [
		[
			"signs with another key",
			`key = (await import("node:crypto")).generateKeyPairSync("ed25519").privateKey;`,
			[SIGNS, ALLOWED],
		],
		["adds a field", "e.extra = 1;", [ALLOWED]],
		["posts far too much", `e.data.note = "x".repeat(200_000);`, [ALLOWED]],
		[
			"uses one event id twice",
			`e.event_id = "01900000-0000-7000-8000-000000000001"; e.data.note = String(process.pid); keep = false;`,
			[OWN_ID],
		],
		[
			"sends a credential",
			`e.data.note = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");`,
			[ALLOWED],
		],
	] as const)
		it(`names the fault when a sender ${name}`, async () => {
			const r = await test(sender(fault));
			assert.ok(!conforms(r));
			assert.deepEqual(failed(r), want);
		});

	it("does not pass a sender that sends nothing, is missing or hangs", async () => {
		for (const command of [
			[process.execPath, "-e", ""],
			[join(dir, "no-such-program")],
		])
			assert.equal(verdict(await test(command)), "unjudged");
		const hung = await test(
			[process.execPath, "-e", "setInterval(() => {}, 1000)"],
			500,
		);
		assert.match(hung[0]?.got ?? "", /in time/);
		assert.equal(verdict(hung), "unjudged");
	});

	it("stops what the command started, when time runs out", {
		timeout: 60_000,
	}, async () => {
		// The child holds the pipe open, so the pipe ends when the child does.
		// Its process number would not say: where nothing collects the dead, as
		// in a container, a killed process keeps it.
		const pipe = join(dir, "held");
		execFileSync("mkfifo", [pipe]);
		const held = text(createReadStream(pipe));
		await test(
			["/bin/sh", "-c", `exec 3>${pipe}; echo up >&3; sleep 300 & wait`],
			3000,
		);
		assert.equal(await held, "up\n");
	});
});

describe("the commands", () => {
	const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
	const run = (args: string[]) =>
		new Promise<{ code: number | null; out: string; err: string }>((done) => {
			const p = spawn(process.execPath, [main, ...args]);
			let out = "";
			let err = "";
			p.stdout.on("data", (c) => {
				out += c;
			});
			p.stderr.on("data", (c) => {
				err += c;
			});
			p.on("close", (code) => done({ code, out, err }));
		});

	it("makes a key once, tests a receiver with it, and says so in JSON", async () => {
		const dir = mkdtempSync(join(tmpdir(), "conformance-"));
		try {
			const file = join(dir, "kit.json");
			const made = await run(["key", file]);
			assert.equal(made.code, 0);
			const publicKey = made.out.trim();
			assert.match(publicKey, /^[A-Za-z0-9_-]{43}$/);
			assert.equal(statSync(file).mode & 0o777, 0o600);
			const kept = readFileSync(file, "utf8");
			assert.equal((await run(["key", file])).code, 2);
			assert.equal(readFileSync(file, "utf8"), kept);

			const [origin, close] = await listening(
				createReceiver({ keys: { kit: publicKey }, store: new MemoryStore() }),
			);
			try {
				const args = ["receiver", origin, "--key", file, "--key-id"];
				const good = await run([...args, "kit", "--json"]);
				assert.equal(good.code, 0);
				assert.equal(JSON.parse(good.out).verdict, "pass");
				const wrong = await run([...args, "someone-else"]);
				assert.equal(wrong.code, 1);
				assert.match(wrong.out, /does not conform/);
				assert.ok(!`${wrong.out}${wrong.err}`.includes(JSON.parse(kept).d));
			} finally {
				close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("explains itself when used wrongly", async () => {
		for (const args of [
			[],
			["receiver", "http://receiver.example.test"],
			["sender", "--key-id", "x", "--public-key", "short", "--", "true"],
			["sender", "--key-id", "x", "--public-key", made.publicKey],
			["receiver", "--no-such-option"],
			[
				"sender",
				"--key-id",
				"x",
				"--public-key",
				made.publicKey,
				"--timeout",
				"soon",
				"--",
				"true",
			],
		]) {
			const r = await run(args);
			assert.equal(r.code, 2, args.join(" "));
			assert.match(r.err, /node src\/main\.ts receiver/);
		}
	});
});

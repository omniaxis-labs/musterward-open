import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { createReceiver } from "../../receiver/src/server.ts";
import { MemoryStore } from "../../receiver/src/store.ts";
import type { Result } from "./report.ts";

/**
 * The sender side: starts the reference receiver on this computer, runs the
 * sender's command twice, and judges every event posted to it. Other requests
 * are the sender's own business, and are answered 404. Each good
 * event is answered 503 the first time, as a receiver that is away would,
 * and taken when it comes again: later in the same run, or in the second.
 * The command finds the receiver's address in CONFORMANCE_ORIGIN, or
 * wherever its words say {origin}.
 */

type Seen = {
	eventId: string;
	/** The same id came before, with another body. */
	reused: boolean;
	/** It came after a 503 for the same event. */
	again: boolean;
	/** What the reference receiver makes of it, whatever it was told. */
	status: number;
	answer: string;
};

const RUN_MS = 120_000;
/** More of a body than this is read and counted, but not kept. */
const KEEP_BYTES = 64 * 1024;

const head = (req: IncomingMessage, name: string) => {
	const v = req.headers[name];
	return typeof v === "string" ? v : "";
};

/**
 * A request whose body is already here, for the receiver to read. Whatever
 * name the sender reached this computer by is its own business.
 */
const replay = (req: IncomingMessage, body: Buffer): IncomingMessage =>
	Object.assign(Readable.from([body]), {
		method: req.method,
		url: req.url,
		socket: req.socket,
		headers: { ...req.headers, host: "127.0.0.1" },
	}) as unknown as IncomingMessage;

/** Runs the command to its end; null, or why it cannot be judged. */
function run(
	command: readonly string[],
	origin: string,
	timeoutMs: number,
): Promise<string | null> {
	return new Promise((resolve) => {
		const words = command.map((w) => w.replaceAll("{origin}", origin));
		const child = spawn(words[0] as string, words.slice(1), {
			stdio: ["ignore", "ignore", "inherit"],
			env: { ...process.env, CONFORMANCE_ORIGIN: origin },
			// A group of its own, so that what it started is stopped with it.
			detached: true,
		});
		const stop = () => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				// Nothing is left, or there are no groups here.
				child.kill("SIGKILL");
			}
		};
		const interrupted = () => {
			stop();
			process.exit(130);
		};
		let late = false;
		const timer = setTimeout(() => {
			late = true;
			stop();
		}, timeoutMs);
		process.once("SIGINT", interrupted);
		process.once("SIGTERM", interrupted);
		process.once("SIGHUP", interrupted);
		// However the kit ends, what it started does not outlive it.
		process.once("exit", stop);
		const done = (problem: string | null) => {
			clearTimeout(timer);
			process.off("SIGINT", interrupted);
			process.off("SIGTERM", interrupted);
			process.off("SIGHUP", interrupted);
			process.off("exit", stop);
			stop();
			resolve(problem);
		};
		child.on("error", () => done("the command could not be started"));
		child.on("exit", () =>
			done(late ? "the command did not finish in time" : null),
		);
	});
}

export async function testSender(o: {
	command: readonly string[];
	keyId: string;
	publicKey: string;
	timeoutMs?: number;
}): Promise<Result[]> {
	const seen: Seen[] = [];
	const bodies = new Map<string, string>();
	const receiver = () =>
		createReceiver({
			keys: { [o.keyId]: o.publicKey },
			store: new MemoryStore(),
			// How much a receiver takes is not the protocol's business.
			eventsPerHour: Number.POSITIVE_INFINITY,
		});
	// The first judges an event that is then turned away; the second keeps it.
	const away = receiver();
	const there = receiver();
	const server = createServer((req, res) => {
		if (req.method !== "POST" || req.url !== "/v1/events") {
			req.resume();
			res.writeHead(404);
			res.end();
			return;
		}
		const eventId = head(req, "musterward-event-id");
		const again = seen.some((s) => s.eventId === eventId && s.status === 202);
		const s: Seen = {
			eventId,
			reused: false,
			again,
			status: 0,
			answer: "",
		};
		const hash = createHash("sha256");
		const parts: Buffer[] = [];
		let size = 0;
		req.on("data", (part: Buffer) => {
			hash.update(part);
			if (size <= KEEP_BYTES) parts.push(part);
			size += part.length;
		});
		const end = res.end.bind(res);
		const write = res.writeHead.bind(res);
		let headers: Parameters<typeof write>[1];
		res.writeHead = ((status: number, h?: typeof headers) => {
			s.status = status;
			headers = h;
			return res;
		}) as typeof res.writeHead;
		res.end = ((text?: unknown) => {
			s.answer = typeof text === "string" ? text.slice(0, 200) : "";
			const body = hash.digest("hex");
			s.reused = (bodies.get(eventId) ?? body) !== body;
			bodies.set(eventId, body);
			seen.push(s);
			if (s.status === 202 && !again) {
				write(503, { "Retry-After": "1" });
				return end();
			}
			write(s.status, headers);
			return end(text as string);
		}) as typeof res.end;
		// Judged once it has all arrived: the receiver may answer sooner.
		req.on("end", () =>
			(again ? there : away)(replay(req, Buffer.concat(parts)), res),
		);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const timeout = o.timeoutMs ?? RUN_MS;
	let problem: string | null;
	try {
		problem = await run(o.command, origin, timeout);
		problem ??= await run(o.command, origin, timeout);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	}

	const all = (
		id: string,
		from: string,
		good: (s: Seen) => boolean,
		got: (s: Seen) => string,
	): Result => {
		const bad = seen.find((s) => !good(s));
		return {
			id,
			level: "must",
			from,
			outcome: bad ? "fail" : seen.length > 0 ? "pass" : "unjudged",
			got: bad
				? got(bad)
				: seen.length > 0
					? "every request"
					: "no event was posted to /v1/events before the command ended",
		};
	};
	const good = seen.filter((s) => s.status === 202);
	const events = new Set(good.map((s) => s.eventId));
	const kept = new Set(good.filter((s) => s.again).map((s) => s.eventId)).size;
	return [
		...(problem === null
			? []
			: [
					{
						id: "runs to its end, so that all it sends is seen",
						level: "must",
						from: "1",
						outcome: "unjudged",
						got: problem,
					} as const,
				]),
		all(
			"signs with the key it was given",
			"1",
			(s) => s.status !== 401,
			() => "401: the key, the timestamp or the signature was refused",
		),
		all(
			"sends only events the protocol allows, with no credential in them",
			"2 to 4",
			(s) => s.status === 202,
			(s) => `${s.status} ${s.answer}`.trim(),
		),
		all(
			"gives each event an id of its own",
			"2",
			(s) => !s.reused,
			() => "one event id came with two different bodies",
		),
		{
			id: "keeps an event it could not deliver, and sends it later",
			level: "should",
			from: "1, Answers (503)",
			outcome: events.size === 0 ? "unjudged" : kept > 0 ? "pass" : "fail",
			got:
				events.size === 0
					? "no good event was sent"
					: `${kept} of ${events.size} came again`,
		},
	];
}

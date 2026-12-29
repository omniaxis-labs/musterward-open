import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/index.ts";
import { SECURITY_TIMEOUT_MS, securityRunner } from "../src/keys.ts";
import { read, startStub, tempHome, testDeps } from "./helpers.ts";
import { initFileKey } from "./sign.test.ts";

function spooled(home: string): string[] {
	const dir = join(home, ".musterward", "spool");
	return existsSync(dir)
		? readdirSync(dir).filter((n) => n.endsWith(".json"))
		: [];
}

function callLog(home: string): Array<Record<string, unknown>> {
	const dir = join(home, ".musterward", "log");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.flatMap((n) => read(join(dir, n)).trim().split("\n"))
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

const args = ["send", "--key-id", "mwk_t", "--workstream", "w", "--heartbeat"];

describe("a Keychain read that never ends", () => {
	let h: ReturnType<typeof tempHome>;
	let pid = 0;
	beforeEach(() => {
		pid = 0;
	});
	afterEach(() => {
		// Whatever happened in the test, never leave the stand-in running.
		const pidFile = join(h.home, "pid");
		if (!pid && existsSync(pidFile))
			pid = Number(readFileSync(pidFile, "utf8"));
		try {
			if (pid) process.kill(pid, "SIGKILL");
		} catch {
			// Already gone, as it should be.
		}
		h.cleanup();
	});

	it("is killed after the limit; the event stays spooled and send exits 0", async () => {
		h = tempHome();
		const bin = join(h.home, "hanging-security");
		const pidFile = join(h.home, "pid");
		// The shell writes the pid file at once, then becomes (exec, same pid)
		// a Node process that ignores SIGTERM and never ends. A Node script
		// writing the file itself could be killed by the limit before it had
		// started, under a loaded parallel run, and leave no pid file.
		const forever = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
		writeFileSync(
			bin,
			`#!/bin/sh
[ "$1" = --warm ] && exit 0
printf '%s' "$$" > ${JSON.stringify(pidFile)}
exec node -e '${forever}'
`,
			{ mode: 0o700 },
		);
		// The first run of a file just written can wait on the system's check
		// of a new program (macOS), which a loaded run can push past the
		// limit before the stand-in has started. Pay that once, untimed.
		execFileSync(bin, ["--warm"]);
		const stub = await startStub();
		try {
			const d = testDeps(h.home, stub.origin, {
				platform: "darwin",
				runSecurity: securityRunner(bin, 400),
			});
			const t0 = Date.now();
			expect(await main(args, d)).toBe(0);
			expect(Date.now() - t0).toBeLessThan(3000);
			expect(stub.requests).toHaveLength(0);
			expect(spooled(h.home)).toHaveLength(1);
			expect(callLog(h.home).at(-1)).toMatchObject({
				command: "send",
				outcome: "spooled",
				reason: "key_unavailable",
			});
			pid = Number(readFileSync(pidFile, "utf8"));
			expect(pid).toBeGreaterThan(0);
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			await stub.close();
		}
	});

	it("is limited to 3 s by default", () => {
		expect(SECURITY_TIMEOUT_MS).toBe(3000);
	});
});

describe("the send budget", () => {
	let h: ReturnType<typeof tempHome>;
	afterEach(() => h.cleanup());

	it("starts when the command is entered, so slow lookups count against it", async () => {
		h = tempHome();
		await initFileKey(testDeps(h.home, undefined));
		let clock = 0;
		const start = Date.now();
		const d = testDeps(h.home, "https://ingest.example.test", {
			now: () => start + clock,
			sleep: async (ms) => {
				clock += ms;
			},
			timeout: (ms) => {
				clock += ms;
				return AbortSignal.abort(new DOMException("t", "TimeoutError"));
			},
			fetch: async () => {
				throw new DOMException("timed out", "TimeoutError");
			},
			// The branch lookup takes its full 2 s.
			gitBranch: async () => {
				clock += 2000;
				return "feat/slow";
			},
		});
		expect(await main(["send", "--key-id", "mwk_t", "--heartbeat"], d)).toBe(0);
		expect(clock).toBeLessThanOrEqual(10_000);
		expect(spooled(h.home)).toHaveLength(1);
	});
});

describe("answers and local refusals", () => {
	let h: ReturnType<typeof tempHome>;
	afterEach(() => h.cleanup());

	for (const status of [200, 201, 204]) {
		it(`a ${status} is not taken as accepted: refused, not retried, kept in the spool`, async () => {
			h = tempHome();
			const pub = await initFileKey(testDeps(h.home, undefined));
			const stub = await startStub(pub);
			try {
				stub.respond(() => ({ status }));
				const d = testDeps(h.home, stub.origin);
				expect(await main(args, d)).toBe(1);
				expect(stub.requests).toHaveLength(1);
				expect(d.sleeps).toEqual([]);
				expect(spooled(h.home)).toHaveLength(1);
				expect(d.stderr.join("\n")).toMatch(/202/);
				expect(callLog(h.home).at(-1)).toMatchObject({
					outcome: "unexpected_status",
					status,
				});
				// A flush meeting the same answer keeps it too.
				expect(await main(["spool", "--flush"], d)).toBe(0);
				expect(stub.requests).toHaveLength(2);
				expect(spooled(h.home)).toHaveLength(1);
			} finally {
				await stub.close();
			}
		});
	}

	it("a missing key is refused locally, logged with a reason, and nothing is left spooled", async () => {
		h = tempHome();
		const d = testDeps(h.home, "https://ingest.example.test");
		expect(await main(args, d)).toBe(2);
		expect(spooled(h.home)).toEqual([]);
		expect(callLog(h.home).at(-1)).toMatchObject({
			command: "send",
			outcome: "refused_locally",
			reason: "no_key",
		});
	});

	it("--codex sends only for agent-turn-complete and quietly logs other types", async () => {
		h = tempHome();
		const pub = await initFileKey(testDeps(h.home, undefined));
		const stub = await startStub(pub);
		try {
			const d = testDeps(h.home, stub.origin);
			const json = JSON.stringify({ type: "session-start", "thread-id": "t" });
			expect(
				await main(
					["send", "--key-id", "k", "--workstream", "w", "--codex", json],
					d,
				),
			).toBe(0);
			expect(stub.requests).toHaveLength(0);
			expect(spooled(h.home)).toEqual([]);
			expect(d.stderr).toEqual([]);
			expect(d.stdout).toEqual([]);
			expect(callLog(h.home).at(-1)).toMatchObject({
				command: "send",
				outcome: "ignored",
				reason: "codex_type",
			});
		} finally {
			await stub.close();
		}
	});
});

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/index.ts";
import {
	loadKey,
	publicKeyOf,
	type SecurityRunner,
	securityRunner,
} from "../src/keys.ts";
import {
	mode,
	read,
	type Stub,
	startStub,
	tempHome,
	testDeps,
} from "./helpers.ts";

type Call = { args: string[]; stdin: string | undefined };

/** A stand-in for /usr/bin/security that keeps items in memory. */
function fakeKeychain(opts: { readBackWrong?: boolean } = {}) {
	const items = new Map<string, string>();
	const calls: Call[] = [];
	const run: SecurityRunner = async (args, stdin) => {
		calls.push({ args, stdin });
		if (args[0] === "-i") {
			// One command per line on stdin, as `security -i` reads them.
			let code = 0;
			for (const line of (stdin ?? "").split("\n").filter(Boolean)) {
				const words = line.trim().split(/\s+/);
				if (words[0] !== "add-generic-password") return { code: 1, stdout: "" };
				const at = (f: string) => words[words.indexOf(f) + 1] ?? "";
				const k = `${at("-s")}/${at("-a")}`;
				if (items.has(k)) code = 45;
				else items.set(k, at("-w"));
			}
			return { code, stdout: "" };
		}
		if (args[0] === "find-generic-password") {
			const at = (f: string) => args[args.indexOf(f) + 1] ?? "";
			const v = items.get(`${at("-s")}/${at("-a")}`);
			if (v === undefined) return { code: 44, stdout: "" };
			const shown = opts.readBackWrong ? "x".repeat(43) : v;
			return { code: 0, stdout: args.includes("-w") ? `${shown}\n` : "" };
		}
		if (args[0] === "delete-generic-password") {
			const at = (f: string) => args[args.indexOf(f) + 1] ?? "";
			return items.delete(`${at("-s")}/${at("-a")}`)
				? { code: 0, stdout: "" }
				: { code: 44, stdout: "" };
		}
		return { code: 1, stdout: "" };
	};
	return { items, calls, run };
}

describe("mw-push init", () => {
	let h: ReturnType<typeof tempHome>;
	beforeEach(() => {
		h = tempHome();
	});
	afterEach(() => h.cleanup());

	it("file store: ~/.musterward/keys/<label> at 0600 in a 0700 directory", async () => {
		const d = testDeps(h.home, undefined);
		expect(
			await main(["init", "--label", "mac-cli", "--store", "file"], d),
		).toBe(0);
		const dir = join(h.home, ".musterward", "keys");
		expect(mode(dir)).toBe(0o700);
		expect(mode(join(dir, "mac-cli"))).toBe(0o600);
		const pub = d.stdout.at(-1) ?? "";
		expect(pub).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const key = await loadKey(d, "mac-cli");
		expect(key.ok && publicKeyOf(key.key)).toBe(pub);
		const seed = read(join(dir, "mac-cli")).trim();
		expect(d.stdout.join("\n")).not.toContain(seed);
		expect(d.stderr.join("\n")).not.toContain(seed);
	});

	it("never overwrites an existing key", async () => {
		const d = testDeps(h.home, undefined);
		await main(["init", "--label", "a", "--store", "file"], d);
		const before = read(join(h.home, ".musterward", "keys", "a"));
		expect(await main(["init", "--label", "a", "--store", "file"], d)).toBe(2);
		expect(read(join(h.home, ".musterward", "keys", "a"))).toBe(before);
	});

	it("an unexpected failure gives a short reason, not a stack", async () => {
		// ~/.musterward is a file, so the keys directory cannot be made.
		writeFileSync(join(h.home, ".musterward"), "");
		const d = testDeps(h.home, undefined);
		expect(await main(["init", "--store", "file"], d)).toBe(1);
		expect(d.stderr).toHaveLength(1);
		expect(d.stderr[0]).toMatch(/^mw-push stopped: E[A-Z]+$/);
		expect(d.stdout).toEqual([]);
	});

	it("refuses a label that is not a plain name", async () => {
		const d = testDeps(h.home, undefined);
		for (const bad of ["../x", "a b", "", "a/b", "-w"]) {
			expect(
				await main(["init", "--label", bad, "--store", "file"], d),
				bad,
			).toBe(2);
		}
		expect(existsSync(join(h.home, ".musterward", "keys"))).toBe(false);
	});

	it("Keychain: the private key goes to security on stdin, never in its arguments", async () => {
		const kc = fakeKeychain();
		const d = testDeps(h.home, undefined, {
			platform: "darwin",
			runSecurity: kc.run,
		});
		expect(await main(["init", "--label", "mac-cli"], d)).toBe(0);
		const seed = kc.items.get("musterward/mac-cli") ?? "";
		expect(seed).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(kc.calls.length).toBeGreaterThan(0);
		for (const c of kc.calls) {
			expect(c.args.join(" ")).not.toContain(seed);
		}
		const add = kc.calls.find((c) => c.args[0] === "-i");
		expect(add?.stdin).toContain(
			"add-generic-password -s musterward -a mac-cli -w ",
		);
		expect(existsSync(join(h.home, ".musterward", "keys", "mac-cli"))).toBe(
			false,
		);
		const pub = d.stdout.at(-1) ?? "";
		const key = await loadKey(d, "mac-cli");
		expect(key.ok && publicKeyOf(key.key)).toBe(pub);
		expect([...d.stdout, ...d.stderr].join("\n")).not.toContain(seed);
	});

	it("Keychain: refuses a label that already has an item", async () => {
		const kc = fakeKeychain();
		kc.items.set("musterward/mac-cli", "x".repeat(43));
		const d = testDeps(h.home, undefined, {
			platform: "darwin",
			runSecurity: kc.run,
		});
		expect(await main(["init", "--label", "mac-cli"], d)).toBe(2);
		expect(kc.items.get("musterward/mac-cli")).toBe("x".repeat(43));
	});

	it("Keychain: a failed write says so without the key or the tool's output", async () => {
		const d = testDeps(h.home, undefined, {
			platform: "darwin",
			runSecurity: async (args) =>
				args[0] === "find-generic-password"
					? { code: 44, stdout: "" }
					: { code: 1, stdout: "" },
		});
		expect(await main(["init", "--label", "mac-cli"], d)).toBe(1);
		expect(d.stdout).toEqual([]);
		expect(d.stderr.join("\n")).toMatch(/Keychain/);
	});
});

describe("send with a Keychain key", () => {
	let h: ReturnType<typeof tempHome>;
	let stub: Stub;
	afterEach(async () => {
		await stub.close();
		h.cleanup();
	});

	it("reads the key with find-generic-password -w and signs with it", async () => {
		h = tempHome();
		const kc = fakeKeychain();
		const d0 = testDeps(h.home, undefined, {
			platform: "darwin",
			runSecurity: kc.run,
		});
		await main(["init", "--label", "mac-cli"], d0);
		const pub = d0.stdout.at(-1) ?? "";
		stub = await startStub(pub);
		const d = testDeps(h.home, stub.origin, {
			platform: "darwin",
			runSecurity: kc.run,
		});
		const code = await main(
			[
				"send",
				"--key-id",
				"mwk_test",
				"--label",
				"mac-cli",
				"--workstream",
				"w",
				"--heartbeat",
			],
			d,
		);
		expect(code).toBe(0);
		expect(stub.requests[0]?.verified).toEqual({ ok: true });
		const seed = kc.items.get("musterward/mac-cli") ?? "";
		for (const c of kc.calls) expect(c.args.join(" ")).not.toContain(seed);
		expect(
			kc.calls.some(
				(c) =>
					c.args.join(" ") ===
					"find-generic-password -s musterward -a mac-cli -w",
			),
		).toBe(true);
	});

	it("says plainly when no key has that label", async () => {
		h = tempHome();
		stub = await startStub();
		const d = testDeps(h.home, stub.origin);
		const code = await main(
			[
				"send",
				"--key-id",
				"k",
				"--label",
				"nope",
				"--workstream",
				"w",
				"--heartbeat",
			],
			d,
		);
		expect(code).toBe(2);
		expect(d.stderr.join("\n")).toMatch(/mw-push init/);
		const odd = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}/x`;
		d.stderr.length = 0;
		expect(
			await main(
				[
					"send",
					"--key-id",
					"k",
					"--label",
					odd,
					"--workstream",
					"w",
					"--heartbeat",
				],
				d,
			),
		).toBe(2);
		expect(d.stderr.join("\n")).not.toContain(odd);
		expect(stub.requests).toHaveLength(0);
	});
});

describe("the real process runner", () => {
	let h: ReturnType<typeof tempHome>;
	afterEach(() => h.cleanup());

	it("spawns the tool with the key on stdin only, as the process's argv shows", async () => {
		h = tempHome();
		// A stand-in for /usr/bin/security that records the argv it was started
		// with and the stdin it read, and keeps items in a JSON file.
		const bin = join(h.home, "fake-security");
		const record = join(h.home, "calls.jsonl");
		const store = join(h.home, "items.json");
		writeFileSync(
			bin,
			`#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const stdin = argv[0] === "-i" ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, stdin }) + "\\n");
const items = fs.existsSync(${JSON.stringify(store)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(store)}, "utf8")) : {};
const at = (w, f) => w[w.indexOf(f) + 1];
if (argv[0] === "-i") {
	for (const line of stdin.split("\\n").filter(Boolean)) {
		const w = line.trim().split(/\\s+/);
		items[at(w, "-s") + "/" + at(w, "-a")] = at(w, "-w");
	}
	fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(items));
	process.exit(0);
}
const v = items[at(argv, "-s") + "/" + at(argv, "-a")];
if (v === undefined) process.exit(44);
if (argv.includes("-w")) process.stdout.write(v + "\\n");
process.exit(0);
`,
			{ mode: 0o700 },
		);
		writeFileSync(join(h.home, "package.json"), '{"type":"commonjs"}');
		const d = testDeps(h.home, undefined, {
			platform: "darwin",
			runSecurity: securityRunner(bin),
		});
		expect(await main(["init", "--label", "mac-cli"], d)).toBe(0);
		const calls = read(record)
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { argv: string[]; stdin: string });
		const seed = (JSON.parse(read(store)) as Record<string, string>)[
			"musterward/mac-cli"
		];
		expect(seed).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(calls.some((c) => c.stdin.includes(seed ?? "?"))).toBe(true);
		for (const c of calls) expect(c.argv.join(" ")).not.toContain(seed);
		const key = await loadKey(d, "mac-cli");
		expect(key.ok && publicKeyOf(key.key)).toBe(d.stdout.at(-1));
	});
});

describe("key files and Keychain clean-up", () => {
	let h: ReturnType<typeof tempHome>;
	beforeEach(() => {
		h = tempHome();
	});
	afterEach(() => h.cleanup());

	it("init removes temporary files a crash left in keys/", async () => {
		const dir = join(h.home, ".musterward", "keys");
		mkdirSync(dir, { recursive: true });
		const tmp = join(dir, ".abc123.999.tmp");
		writeFileSync(tmp, "half a key");
		const old = (Date.now() - 10 * 60_000) / 1000;
		utimesSync(tmp, old, old);
		const d = testDeps(h.home, undefined);
		expect(await main(["init", "--store", "file"], d)).toBe(0);
		expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
	});

	it("refuses, with a warning, a key file that others can read", async () => {
		const d0 = testDeps(h.home, undefined);
		await main(["init", "--store", "file"], d0);
		const path = join(h.home, ".musterward", "keys", "default");
		const stub = await startStub();
		try {
			for (const loose of [0o640, 0o604]) {
				chmodSync(path, loose);
				const k = await loadKey(d0, "default");
				expect(k).toEqual({ ok: false, reason: "insecure" });
				const d = testDeps(h.home, stub.origin);
				expect(
					await main(
						["send", "--key-id", "k", "--workstream", "w", "--heartbeat"],
						d,
					),
				).toBe(2);
				expect(d.stderr.join("\n")).toMatch(/chmod 600/);
			}
			expect(stub.requests).toHaveLength(0);
		} finally {
			await stub.close();
		}
	});

	it("Keychain: a read-back that does not match deletes the item, so init can run again", async () => {
		const bad = fakeKeychain({ readBackWrong: true });
		const d = testDeps(h.home, undefined, {
			platform: "darwin",
			runSecurity: bad.run,
		});
		expect(await main(["init", "--label", "mac-cli"], d)).toBe(1);
		expect(bad.items.has("musterward/mac-cli")).toBe(false);
		const del = bad.calls.find((c) => c.args[0] === "delete-generic-password");
		expect(del?.args.join(" ")).toBe(
			"delete-generic-password -s musterward -a mac-cli",
		);
		const good = fakeKeychain();
		for (const [k, v] of bad.items) good.items.set(k, v);
		const d2 = testDeps(h.home, undefined, {
			platform: "darwin",
			runSecurity: good.run,
		});
		expect(await main(["init", "--label", "mac-cli"], d2)).toBe(0);
	});
});

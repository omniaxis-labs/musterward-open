import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	branchSlug,
	clearConfig,
	gitBranch,
	updateConfig,
	writeConfig,
	writeConfigValue,
} from "../src/config.ts";
import { main } from "../src/index.ts";
import {
	mode,
	read,
	type Stub,
	startStub,
	tempHome,
	testDeps,
} from "./helpers.ts";
import { initFileKey } from "./sign.test.ts";

describe("mw-push config set", () => {
	let h: ReturnType<typeof tempHome>;
	beforeEach(() => {
		h = tempHome();
	});
	afterEach(() => h.cleanup());

	it("writes ids only to ~/.musterward/config.json at 0600", async () => {
		const d = testDeps(h.home, undefined);
		expect(await main(["config", "set", "key-id", "mwk_abc"], d)).toBe(0);
		expect(await main(["config", "set", "label", "mac-cli"], d)).toBe(0);
		const path = join(h.home, ".musterward", "config.json");
		expect(mode(path)).toBe(0o600);
		expect(JSON.parse(read(path))).toEqual({
			key_id: "mwk_abc",
			label: "mac-cli",
		});
	});

	it("refuses an unknown setting or a bad value without echoing it", async () => {
		const d = testDeps(h.home, undefined);
		expect(await main(["config", "set", "origin", "x"], d)).toBe(2);
		expect(await main(["config", "set", "key-id", "has space!"], d)).toBe(2);
		expect(await main(["config", "set", "label", "../up"], d)).toBe(2);
		expect(await main(["config", "set", "key-id"], d)).toBe(2);
		expect(d.stderr.join("\n")).not.toContain("has space!");
		expect(d.stderr.join("\n")).not.toContain("../up");
	});
});

describe("send defaults", () => {
	let h: ReturnType<typeof tempHome>;
	let stub: Stub;
	beforeEach(async () => {
		h = tempHome();
		const pub = await initFileKey(testDeps(h.home, undefined), "lab");
		stub = await startStub(pub);
	});
	afterEach(async () => {
		await stub.close();
		h.cleanup();
	});

	const env = (extra: Record<string, string> = {}) => ({
		MW_INGEST_ORIGIN: stub.origin,
		...extra,
	});

	it("takes the key id from the flag, then MW_KEY_ID, then config", async () => {
		const d0 = testDeps(h.home, stub.origin);
		await main(["config", "set", "key-id", "mwk_cfg"], d0);
		await main(["config", "set", "label", "lab"], d0);
		const base = ["send", "--workstream", "w", "--heartbeat"];
		await main(base, testDeps(h.home, stub.origin));
		await main(
			base,
			testDeps(h.home, stub.origin, { env: env({ MW_KEY_ID: "mwk_env" }) }),
		);
		await main(
			[...base, "--key-id", "mwk_flag"],
			testDeps(h.home, stub.origin, { env: env({ MW_KEY_ID: "mwk_env" }) }),
		);
		expect(stub.requests.map((r) => r.headers["musterward-key"])).toEqual([
			"mwk_cfg",
			"mwk_env",
			"mwk_flag",
		]);
		expect(stub.requests.every((r) => r.verified?.ok)).toBe(true);
	});

	it("takes the label from the flag, then MW_KEY_LABEL, then config, then default", async () => {
		const base = ["send", "--key-id", "k", "--workstream", "w", "--heartbeat"];
		// No key called "default" exists, so only a resolved "lab" can sign.
		expect(await main(base, testDeps(h.home, stub.origin))).toBe(2);
		expect(
			await main(
				base,
				testDeps(h.home, stub.origin, { env: env({ MW_KEY_LABEL: "lab" }) }),
			),
		).toBe(0);
		await main(["config", "set", "label", "lab"], testDeps(h.home, undefined));
		expect(await main(base, testDeps(h.home, stub.origin))).toBe(0);
		expect(
			await main(
				[...base, "--label", "nope"],
				testDeps(h.home, stub.origin, { env: env({ MW_KEY_LABEL: "lab" }) }),
			),
		).toBe(2);
		expect(stub.requests).toHaveLength(2);
	});

	it("takes the workstream from the flag, then MW_WORKSTREAM, then the git branch", async () => {
		await main(
			["config", "set", "key-id", "mwk_cfg"],
			testDeps(h.home, undefined),
		);
		await main(["config", "set", "label", "lab"], testDeps(h.home, undefined));
		const git = async () => "Feat/Checkout_Port";
		await main(
			["send", "--heartbeat"],
			testDeps(h.home, stub.origin, { gitBranch: git }),
		);
		await main(
			["send", "--heartbeat"],
			testDeps(h.home, stub.origin, {
				gitBranch: git,
				env: env({ MW_WORKSTREAM: "from-env" }),
			}),
		);
		await main(
			["send", "--heartbeat", "--workstream", "from-flag"],
			testDeps(h.home, stub.origin, {
				gitBranch: git,
				env: env({ MW_WORKSTREAM: "from-env" }),
			}),
		);
		expect(stub.requests.map((r) => r.json?.workstream)).toEqual([
			"feat-checkout-port",
			"from-env",
			"from-flag",
		]);
	});

	it("refuses plainly when there is no workstream at all", async () => {
		await main(
			["config", "set", "key-id", "mwk_cfg"],
			testDeps(h.home, undefined),
		);
		const d = testDeps(h.home, stub.origin, { gitBranch: async () => null });
		expect(await main(["send", "--heartbeat", "--label", "lab"], d)).toBe(2);
		expect(d.stderr.join("\n")).toMatch(/--workstream/);
		expect(d.stderr.join("\n")).toMatch(/MW_WORKSTREAM/);
		expect(stub.requests).toHaveLength(0);
	});

	it("once configured, the Codex notify line works with only --codex", async () => {
		await main(
			["config", "set", "key-id", "mwk_cfg"],
			testDeps(h.home, undefined),
		);
		await main(["config", "set", "label", "lab"], testDeps(h.home, undefined));
		const json = JSON.stringify({
			type: "agent-turn-complete",
			"thread-id": "t-9",
		});
		// main is not a piece of work of its own: nothing is sent.
		const onMain = testDeps(h.home, stub.origin, {
			gitBranch: async () => "main",
		});
		expect(await main(["send", "--codex", json], onMain)).toBe(0);
		expect(stub.requests).toHaveLength(0);
		const d = testDeps(h.home, stub.origin, {
			gitBranch: async () => "feat/checkout-form",
		});
		expect(await main(["send", "--codex", json], d)).toBe(0);
		expect(stub.requests[0]?.json).toMatchObject({
			kind: "session.status",
			workstream: "feat-checkout-form",
			source: { tool: "codex", session: "t-9" },
			data: {
				moment: "turn",
				title: "Checkout form",
				branch: "feat/checkout-form",
			},
		});
	});

	it("ignores a config file that is not ids", async () => {
		writeFileSync(
			join(h.home, ".musterward", "config.json"),
			'{"key_id":"bad id!","label":"../x"}',
			{ mode: 0o600 },
		);
		const d = testDeps(h.home, stub.origin);
		expect(await main(["send", "--workstream", "w", "--heartbeat"], d)).toBe(2);
		expect(d.stderr.join("\n")).not.toContain("bad id!");
	});
});

describe("branchSlug", () => {
	it("turns a branch name into a workstream slug", () => {
		expect(branchSlug("feat/ingest")).toBe("feat-ingest");
		expect(branchSlug("Feat/Checkout_Port")).toBe("feat-checkout-port");
		expect(branchSlug("--x--")).toBe("x");
		expect(branchSlug("Ünïcode")).toBe("unicode");
		expect(branchSlug("a".repeat(100))).toBe("a".repeat(63));
		expect(branchSlug(`${"a".repeat(62)}-b`)).toBe("a".repeat(62));
		expect(branchSlug("HEAD")).toBeNull();
		expect(branchSlug("///")).toBeNull();
		expect(branchSlug("")).toBeNull();
	});
});

describe("gitBranch", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "mw-push-git-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("reads the current branch with git, and gives null outside a repository", async () => {
		expect(await gitBranch(dir)).toBeNull();
		const git = (...a: string[]) =>
			execFileSync(
				"git",
				[
					"-C",
					dir,
					"-c",
					"user.name=t",
					"-c",
					"user.email=t@example.test",
					...a,
				],
				{
					stdio: "ignore",
				},
			);
		git("init", "-q");
		git("checkout", "-q", "-b", "Feature/Real_Branch");
		git("commit", "-q", "--allow-empty", "-m", "x");
		expect(await gitBranch(dir)).toBe("Feature/Real_Branch");
	});
});

describe("settings the helper does not know", () => {
	it("keeps them through every way it rewrites the file", () => {
		const home = tempHome();
		try {
			const path = join(home.home, ".musterward", "config.json");
			mkdirSync(join(home.home, ".musterward"), { recursive: true });
			const later = { list: ["a", "b"], on: true };
			writeFileSync(path, JSON.stringify({ key_id: "mwk_a", later, label: 7 }));
			writeConfig(home.home, { device_name: "Laptop" });
			writeConfigValue(home.home, "questions", "local");
			updateConfig(home.home, { key_id: "mwk_b" }, ["device_name"]);
			clearConfig(home.home, ["questions"]);
			// One it knows, with a value it cannot use, is dropped as before.
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
				key_id: "mwk_b",
				later,
			});
		} finally {
			home.cleanup();
		}
	});
});

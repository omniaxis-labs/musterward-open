import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { tempHome } from "./helpers.ts";
import {
	bin,
	importsOnlyItsOwn,
	namesNoHost,
	PROCESS_USERS,
	PROGRAMS,
	reached,
	root,
	src,
	startsOnly,
} from "./package-rules.ts";

const run = promisify(execFile);
describe("what the package may contain", () => {
	const pkg = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	) as Record<string, unknown>;

	it("has no run-time dependencies and no install scripts", () => {
		expect(pkg.dependencies).toBeUndefined();
		expect(pkg.optionalDependencies).toBeUndefined();
		expect(pkg.peerDependencies).toBeUndefined();
		const scripts = (pkg.scripts ?? {}) as Record<string, string>;
		for (const s of ["preinstall", "install", "postinstall", "prepare"])
			expect(scripts[s], s).toBeUndefined();
	});

	it("imports only Node built-ins and its own files", () => {
		expect(reached().length).toBeGreaterThan(20);
		importsOnlyItsOwn([...reached(), bin]);
	});

	it("loads node:child_process only by a dynamic import, used only for named programs", () => {
		// Every call is listed in the activity log.
		startsOnly(reached(), PROCESS_USERS, PROGRAMS);
		const keys = readFileSync(join(src, "keys.ts"), "utf8");
		expect(keys).toContain('"/usr/bin/security"');
		const config = readFileSync(join(src, "config.ts"), "utf8");
		expect(config).toMatch(
			/"git",\s*\[\s*"rev-parse",\s*"--abbrev-ref",\s*"HEAD"\s*\]/,
		);
	});

	it("has no way to update itself or reach a host it was not given", () => {
		namesNoHost([...reached(), bin]);
	});
});

describe("the bin", () => {
	let h: ReturnType<typeof tempHome> | undefined;
	afterEach(() => h?.cleanup());

	it("is a Node script with a shebang that runs init and a dry run", async () => {
		expect(readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(
			true,
		);
		expect(statSync(bin).mode & 0o111).not.toBe(0);
		h = tempHome();
		const env = {
			PATH: process.env.PATH ?? "",
			HOME: h.home,
			MW_INGEST_ORIGIN: "https://ingest.example.test",
		};
		const init = await run(bin, ["init", "--label", "ci", "--store", "file"], {
			env,
		});
		expect(init.stdout.trim()).toMatch(/[A-Za-z0-9_-]{43}$/);
		const dry = await run(
			bin,
			[
				"send",
				"--key-id",
				"mwk_ci",
				"--label",
				"ci",
				"--workstream",
				"w",
				"--heartbeat",
				"--dry-run",
			],
			{ env },
		);
		expect(dry.stdout).toContain("POST https://ingest.example.test/v1/events");
		expect(dry.stderr).toBe("");
		// Two cold Node starts of the real bin: well past vitest's 5 s default
		// when the whole suite runs in parallel, so this test gets its own.
	}, 30_000);

	it("exits 2 with usage on a bad command", async () => {
		h = tempHome();
		await expect(
			run(bin, ["frobnicate"], {
				env: { PATH: process.env.PATH ?? "", HOME: h.home },
			}),
		).rejects.toMatchObject({ code: 2 });
	});
});

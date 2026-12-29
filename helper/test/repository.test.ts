import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normaliseRepository } from "../src/intake/repository.ts";
import { repositoryOption } from "../src/repository-option.ts";
import { REMOTES } from "./samples.ts";

describe("the repository normaliser", () => {
	it("gives one spelling for every way a repository is cloned, and nothing for a local path", () => {
		for (const [remote, repository] of REMOTES)
			expect(normaliseRepository(remote), remote).toBe(repository);
	});
});

describe("--repository", () => {
	it("takes every remote address, and the host/owner/name form its own error names", () => {
		for (const [remote, repository] of REMOTES)
			expect(repositoryOption(remote), remote).toBe(repository);
		expect(repositoryOption("github.com/Acme/Web-App")).toBe(
			"github.com/acme/web-app",
		);
		expect(repositoryOption("git.example.test/group/sub/proj.git")).toBe(
			"git.example.test/group/sub/proj",
		);
	});

	it("refuses a folder that is here, however much it looks like an address", () => {
		const was = process.cwd();
		const dir = mkdtempSync(join(tmpdir(), "mw-push-folder-"));
		try {
			mkdirSync(join(dir, "work.old", "client", "project"), {
				recursive: true,
			});
			process.chdir(dir);
			expect(repositoryOption("work.old/client/project")).toBeNull();
			expect(repositoryOption("github.com/acme/web")).toBe(
				"github.com/acme/web",
			);
		} finally {
			process.chdir(was);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("still refuses anything that could be a folder or is not an address", () => {
		for (const given of [
			"acme/web-app",
			"github.com/acme",
			"./github.com/a/b",
			"../git.example.test/a/b",
			"~/code.d/a/b",
			"/srv/git.example.test/a/b",
			"github.com/a/../b",
			"github.com/a/b?x=1",
			"github.com/a/b#x",
			"github.com/a b/c",
			"github.com\\a\\b",
			"user:secret@github.com/a/b",
		])
			expect(repositoryOption(given), given).toBeNull();
	});
});

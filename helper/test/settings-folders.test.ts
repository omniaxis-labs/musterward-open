import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { addNote } from "../src/agent-note.ts";
import {
	hooksState,
	install,
	installEach,
	settingsFolders,
} from "../src/hooks.ts";
import { main } from "../src/index.ts";
import { tempHome, testDeps } from "./helpers.ts";

/**
 * More than one account in one coding tool: each account has a settings
 * folder of its own (CLAUDE_CONFIG_DIR, CODEX_HOME), and a tool started with
 * one reads its hooks from there and nowhere else.
 */

let h: { home: string; cleanup: () => void };
beforeEach(() => {
	h = tempHome();
	mkdirSync(at(".claude"));
});
afterEach(() => h.cleanup());

const at = (...p: string[]) => join(h.home, ...p);
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const run = async (args: string[], env: Record<string, string> = {}) => {
	const d = testDeps(h.home, undefined, {
		env,
		run: async () => ({ code: 0, stdout: "0.1.0\n" }),
	});
	const code = await main(["hooks", ...args], d);
	return { code, err: d.stderr.join("\n") };
};
const HOOK = "session start --tool claude-code";
const withWork = () => {
	mkdirSync(at(".claude-work"), { recursive: true });
	return [
		"install",
		"--tool",
		"claude-code",
		"--folder",
		at(".claude-work"),
		"--yes",
	];
};

describe("a settings folder for each account", () => {
	it("gets the hooks beside the usual folder, each file listed first", async () => {
		const r = await run(withWork());
		expect(r.code).toBe(0);
		expect(r.err).toContain("~/.claude/settings.json: add");
		expect(r.err).toContain("~/.claude-work/settings.json: add");
		expect(read(at(".claude", "settings.json"))).toContain(HOOK);
		expect(read(at(".claude-work", "settings.json"))).toContain(HOOK);
	});

	it("can be added later, and leaves the usual folder's hooks as they are", async () => {
		await run(["install", "--yes"]);
		const before = read(at(".claude", "settings.json"));
		const r = await run(withWork());
		expect(r.err).not.toContain("~/.claude/settings.json: add");
		expect(read(at(".claude", "settings.json"))).toBe(before);
		expect(read(at(".claude-work", "settings.json"))).toContain(HOOK);
		expect((await run(withWork())).err).toContain("already on");
	});

	it("is found from the tool's own setting, when the command runs with it", async () => {
		for (const f of [".claude-two", ".codex", "codex-two"]) mkdirSync(at(f));
		await run(["install", "--yes"], {
			CLAUDE_CONFIG_DIR: at(".claude-two"),
			CODEX_HOME: at("codex-two"),
		});
		expect(read(at(".claude-two", "settings.json"))).toContain(HOOK);
		expect(read(at("codex-two", "hooks.json"))).toContain("mw-push");
		expect(read(at("codex-two", "config.toml"))).toContain("notify");
		expect(read(at(".codex", "config.toml"))).toContain("notify");
	});

	it("is remembered: a later install replaces old hooks in every folder", async () => {
		await run(withWork());
		// An earlier helper's hooks: other commands, in the files and the record.
		for (const f of [
			at(".claude", "settings.json"),
			at(".claude-work", "settings.json"),
			at(".musterward", "hooks.json"),
		])
			writeFileSync(f, read(f).replaceAll(" session start", " session begin"));
		await run(["install", "--yes"]);
		for (const f of [".claude", ".claude-work"]) {
			const text = read(at(f, "settings.json"));
			expect(text, f).toContain(HOOK);
			expect(text, f).not.toContain("session begin");
		}
	});

	it("is cleaned by remove, which then forgets it", async () => {
		const args = withWork();
		writeFileSync(at(".claude-work", "settings.json"), '{"model":"mine"}\n');
		await run(args);
		await run(["remove", "--yes"]);
		expect(JSON.parse(read(at(".claude-work", "settings.json")))).toEqual({
			model: "mine",
		});
		expect(hooksState(h.home)["claude-code"]).toBe(false);
		expect(settingsFolders(h.home, "claude-code")).toEqual([at(".claude")]);
		await run(["install", "--yes"]);
		expect(read(at(".claude-work", "settings.json"))).not.toContain(HOOK);
	});

	it("is not made again when the person deleted it", async () => {
		await run(withWork());
		rmSync(at(".claude-work"), { recursive: true });
		expect((await run(["install", "--yes"])).code).toBe(0);
		expect(existsSync(at(".claude-work"))).toBe(false);
	});

	it("gets the note for agents too, and remove takes it out", async () => {
		await run(withWork());
		const hd = {
			home: h.home,
			activity: new Activity(h.home, Date.now),
			now: Date.now,
		};
		expect(addNote(hd, "claude-code")).toBe(true);
		expect(addNote(hd, "claude-code")).toBe(false);
		for (const f of [".claude", ".claude-work"])
			expect(read(at(f, "CLAUDE.md")), f).toContain("mw-push send");
		await run(["remove", "--yes"]);
		for (const f of [".claude", ".claude-work"])
			expect(existsSync(at(f, "CLAUDE.md")), f).toBe(false);
	});

	it("says when it is run without the usual folder, and finds the tool by its setting", async () => {
		rmSync(at(".claude"), { recursive: true });
		mkdirSync(at(".claude-two"));
		const r = await run(["install", "--yes"], {
			CLAUDE_CONFIG_DIR: at(".claude-two"),
		});
		expect(r.code).toBe(0);
		expect(read(at(".claude-two", "settings.json"))).toContain(HOOK);
	});

	it.each([
		[["--folder", "/nowhere/at/all", "--tool", "claude-code"], "not a folder"],
		[["--folder", "/"], "--tool"],
		[["--folder", "/", "--tool", "grok-build"], "Claude Code and Codex"],
		[["--tool", "claude-code", "--folder"], "not a folder"],
	])("refuses %j before anything changes", async (args, why) => {
		const r = await run(["install", "--yes", ...args]);
		expect(r.code).toBe(2);
		expect(r.err).toContain(why);
		expect(existsSync(at(".claude", "settings.json"))).toBe(false);
	});
});

describe("one settings folder in trouble leaves the others right", () => {
	const usual = () => at(".claude", "settings.json");
	const work = () => at(".claude-work", "settings.json");
	const old = () => {
		for (const f of [usual(), work(), at(".musterward", "hooks.json")])
			writeFileSync(f, read(f).replaceAll(" session start", " session begin"));
	};
	const hd = () => ({
		home: h.home,
		activity: new Activity(h.home, Date.now),
		now: Date.now,
	});

	it("records the good one when the other cannot be written, and says which", async () => {
		const args = withWork();
		writeFileSync(work(), "{}\n");
		chmodSync(work(), 0o444);
		const r = await run(args);
		expect(r.code).toBe(1);
		expect(r.err).toContain(
			"Not added to Claude Code (~/.claude-work/settings.json)",
		);
		expect(r.err).toContain("on for the rest");
		expect(read(usual())).toContain(HOOK);
		expect((await run(["remove", "--yes"])).code).toBe(0);
		expect(read(usual())).not.toContain("mw-push");
	});

	it("updates the good one when the other cannot be written", async () => {
		const args = withWork();
		for (const f of [usual(), work()]) writeFileSync(f, '{"model":"mine"}\n');
		await run(args);
		old();
		chmodSync(work(), 0o444);
		const r = await run(["install", "--yes"]);
		expect(r.code).toBe(1);
		expect(read(usual())).toContain(HOOK);
		expect(read(usual())).not.toContain("session begin");
		// Made writable again, the next run finishes the job.
		chmodSync(work(), 0o644);
		expect((await run(["install", "--yes"])).code).toBe(0);
		expect(read(work())).toContain(HOOK);
		expect(read(work())).not.toContain("session begin");
	});

	it.each([".claude", ".claude-work"])(
		"names %s when its file cannot be read, on install and on remove",
		async (bad) => {
			const args = withWork();
			writeFileSync(at(bad, "settings.json"), "not json");
			const r = await run(args);
			expect(r.code).toBe(1);
			expect(r.err).toContain(`Not added to Claude Code (~/${bad}/`);
			expect(read(at(bad, "settings.json"))).toBe("not json");

			rmSync(at(bad, "settings.json"));
			expect((await run(args)).code).toBe(0);
			writeFileSync(at(bad, "settings.json"), "not json");
			const out = await run(["remove", "--yes"]);
			expect(out.code).toBe(1);
			expect(out.err).toContain(
				`Claude Code (~/${bad}/settings.json) still has`,
			);
		},
	);

	it("takes on a folder copied from the usual one, hooks and all", async () => {
		await run(["install", "--yes"]);
		const args = withWork();
		copyFileSync(usual(), work());
		const r = await run(args);
		expect(r.err).toContain("already has Musterward's hooks");
		expect(read(work())).toBe(read(usual()));
		await run(["remove", "--yes"]);
		expect(read(work())).not.toContain("mw-push");
	});

	it("puts the hooks back in a folder deleted and made again", async () => {
		await run(withWork());
		rmSync(at(".claude-work"), { recursive: true });
		expect((await run(withWork())).code).toBe(0);
		expect(read(work())).toContain(HOOK);
	});

	it("keeps a folder that is away through an update and a remove, and cleans it when it is back", async () => {
		await run(withWork());
		old();
		renameSync(at(".claude-work"), at("elsewhere"));
		expect((await run(["install", "--yes"])).err).toContain("not there now");
		expect(existsSync(at(".claude-work"))).toBe(false);
		renameSync(at("elsewhere"), at(".claude-work"));
		await run(["install", "--yes"]);
		expect(read(work())).toContain(HOOK);

		renameSync(at(".claude-work"), at("elsewhere"));
		const gone = await run(["remove", "--yes"]);
		expect(gone.code).toBe(0);
		expect(gone.err).toContain("~/.claude-work/settings.json was left");
		expect(hooksState(h.home)["claude-code"]).toBe(false);
		renameSync(at("elsewhere"), at(".claude-work"));
		expect((await run(["remove", "--yes"])).code).toBe(0);
		expect(read(work())).not.toContain("mw-push");
		expect((await run(["remove", "--yes"])).err).toContain(
			"nothing to take out",
		);
	});

	it("adds one note to an instructions file two folders share", async () => {
		const args = withWork();
		writeFileSync(at(".claude", "CLAUDE.md"), "# Mine\n");
		symlinkSync(at(".claude", "CLAUDE.md"), at(".claude-work", "CLAUDE.md"));
		await run(args);
		addNote(hd(), "claude-code");
		expect(
			read(at(".claude", "CLAUDE.md")).match(/Musterward: added by/g),
		).toHaveLength(1);
		await run(["remove", "--yes"]);
		expect(read(at(".claude", "CLAUDE.md"))).toBe("# Mine\n");
	});

	it("names every file in the part of the portal's question a small dialog shows", async () => {
		const args = withWork();
		install({ ...hd(), folders: [args[4] as string] }, "claude-code");
		old();
		const { stepRunner } = await import("../src/commands.ts");
		const step = stepRunner(testDeps(h.home, undefined), async () => 0);
		const plan = await step.plan({ id: "r", kind: "hooks_install" } as never, [
			"claude-code",
		]);
		expect(plan[0]).toContain("~/.claude/settings.json");
		expect(plan[0]).toContain("~/.claude-work/settings.json");
		expect((plan[0] as string).length).toBeLessThan(900);
	});

	it("installs over a read-only file mended in the same moment", async () => {
		// A copy keeps the file's mode, so a second copy of the same name could
		// not be written over a read-only one.
		mkdirSync(at(".codex"));
		const toml = at(".codex", "config.toml");
		writeFileSync(toml, 'model = "mine"\n');
		chmodSync(toml, 0o444);
		const now = () => Date.parse("2026-12-28T13:47:20.123Z");
		const go = () => installEach({ ...hd(), now }, "codex");
		expect(go().skipped).toHaveLength(1);
		chmodSync(toml, 0o644);
		writeFileSync(toml, 'model = "mended"\n');
		expect(go().skipped).toEqual([]);
		expect(read(toml)).toContain("notify");
		// Each copy is kept, as the file was found each time.
		const copies = readdirSync(at(".musterward", "backups"))
			.filter((f) => f.includes("config.toml"))
			.map((f) => read(at(".musterward", "backups", f)));
		expect(copies.sort()).toEqual(['model = "mended"\n', 'model = "mine"\n']);
	});

	it("treats Codex's two files each on its own", async () => {
		mkdirSync(at(".codex"));
		const hooks = at(".codex", "hooks.json");
		const toml = at(".codex", "config.toml");
		writeFileSync(hooks, '{"mine":1}\n');
		writeFileSync(toml, 'model = "mine"\n');
		const codex = ["install", "--tool", "codex", "--yes"];
		chmodSync(toml, 0o444);
		const first = await run(codex);
		expect(first.code).toBe(1);
		expect(first.err).toContain("Not added to Codex (~/.codex/config.toml)");
		expect(first.err).not.toContain("Not added to Codex (~/.codex/hooks.json)");
		expect(read(hooks)).toContain("mw-push");
		// The fault is said each time, not hidden by the file that worked.
		expect((await run(codex)).code).toBe(1);
		chmodSync(toml, 0o644);
		expect((await run(codex)).code).toBe(0);
		expect(read(toml)).toContain("notify");

		// The helper moved: the same, on an update.
		for (const f of [hooks, toml, at(".musterward", "hooks.json")])
			writeFileSync(f, read(f).replaceAll("bin/mw-push", "bin/old/mw-push"));
		chmodSync(toml, 0o444);
		expect((await run(codex)).code).toBe(1);
		expect(read(hooks)).toContain("mw-push");
		expect(read(hooks)).not.toContain("old/mw-push");
		chmodSync(toml, 0o644);
		expect((await run(codex)).code).toBe(0);
		expect(read(toml)).not.toContain("old/mw-push");
		expect(read(toml).match(/^notify/gm)).toHaveLength(1);
		await run(["remove", "--yes"]);
		expect(read(toml)).toBe('model = "mine"\n');
		expect(JSON.parse(read(hooks))).toEqual({ mine: 1 });
	});

	it("leaves a person's own notify program in Codex alone", async () => {
		mkdirSync(at(".codex"));
		const own = 'notify = ["my-own"]\n';
		writeFileSync(at(".codex", "config.toml"), own);
		expect((await run(["install", "--tool", "codex", "--yes"])).code).toBe(0);
		await run(["remove", "--yes"]);
		expect(read(at(".codex", "config.toml"))).toBe(own);
	});

	it("takes older hooks out of a copied folder, so none is left behind", async () => {
		await run(["install", "--yes"]);
		const args = withWork();
		copyFileSync(usual(), work());
		old();
		await run(args);
		for (const f of [usual(), work()]) {
			expect(read(f)).toContain(HOOK);
			expect(read(f)).not.toContain("session begin");
		}
		await run(["remove", "--yes"]);
		expect(read(work())).not.toContain("mw-push");
	});

	it("takes older hooks out of a folder that came back after a remove", async () => {
		await run(withWork());
		old();
		renameSync(at(".claude-work"), at("elsewhere"));
		await run(["remove", "--yes"]);
		renameSync(at("elsewhere"), at(".claude-work"));
		await run(withWork());
		expect(read(work())).toContain(HOOK);
		expect(read(work())).not.toContain("session begin");
	});

	it("finishes a folder that failed the first time with the command it says to run", async () => {
		const args = withWork();
		writeFileSync(work(), "not json");
		expect((await run(args)).err).toContain(
			"Fix it, then run mw-push hooks install again",
		);
		rmSync(work());
		expect((await run(["install", "--yes"])).code).toBe(0);
		expect(read(work())).toContain(HOOK);
	});

	it("never puts back, for the portal, a hook the person took out by hand", async () => {
		await run(["install", "--yes"]);
		const mine = JSON.parse(read(usual()));
		delete mine.hooks.PreToolUse;
		writeFileSync(usual(), JSON.stringify(mine));
		const { stepRunner } = await import("../src/commands.ts");
		const d = testDeps(h.home, undefined, {
			run: async () => ({ code: 0, stdout: "0.1.0\n" }),
		});
		const step = stepRunner(d, async () => 0);
		const request = { id: "r", kind: "hooks_install" } as never;
		expect(await step.plan(request, ["claude-code"])).toEqual([
			"The hooks are already on.",
		]);
		await step.run(request, ["claude-code"]);
		expect(JSON.parse(read(usual())).hooks.PreToolUse).toBeUndefined();
		// Run by the person, it is listed first, and put back.
		const r = await run(["install", "--yes"]);
		expect(r.err).toContain("on PreToolUse");
		expect(JSON.parse(read(usual())).hooks.PreToolUse).toBeDefined();
	});

	it("names a folder that is away when there is nothing else to do", async () => {
		await run(withWork());
		renameSync(at(".claude-work"), at("elsewhere"));
		const r = await run(["install", "--yes"]);
		expect(r.err).toContain("already on");
		expect(r.err).toContain("~/.claude-work/settings.json was left");
	});

	it("takes older hooks out of a copy named only after the usual folder was updated", async () => {
		await run(["install", "--yes"]);
		const args = withWork();
		copyFileSync(usual(), work());
		old();
		await run(["install", "--yes"]);
		await run(args);
		expect(read(work())).toContain(HOOK);
		expect(read(work())).not.toContain("session begin");
		await run(["remove", "--yes"]);
		expect(read(work())).not.toContain("mw-push");
	});

	it("leaves out, for the portal, what the person took out even when it updates the rest", async () => {
		await run(["install", "--yes"]);
		for (const f of [usual(), at(".musterward", "hooks.json")])
			writeFileSync(f, read(f).replaceAll("bin/mw-push", "bin/old/mw-push"));
		const mine = JSON.parse(read(usual()));
		delete mine.hooks.PreToolUse;
		writeFileSync(usual(), JSON.stringify(mine));
		const { stepRunner } = await import("../src/commands.ts");
		const d = testDeps(h.home, undefined, {
			run: async () => ({ code: 0, stdout: "0.1.0\n" }),
		});
		const step = stepRunner(d, async () => 0);
		const request = { id: "r", kind: "hooks_install" } as never;
		const plan = await step.plan(request, ["claude-code"]);
		expect(plan).not.toContainEqual(
			expect.stringContaining('" on PreToolUse: '),
		);
		await step.run(request, ["claude-code"]);
		const now = read(usual());
		expect(now).toContain(HOOK);
		expect(now).not.toContain("old/mw-push");
		expect(JSON.parse(now).hooks.PreToolUse).toBeUndefined();
		// It is settled: asked again, the portal has nothing more to do.
		expect(await step.plan(request, ["claude-code"])).toEqual([
			"The hooks are already on.",
		]);
	});

	it("keeps a link the person made, and empties the file behind it", async () => {
		await run(["install", "--yes"]);
		mkdirSync(at("dotfiles"));
		renameSync(usual(), at("dotfiles", "settings.json"));
		symlinkSync(at("dotfiles", "settings.json"), usual());
		await run(["remove", "--yes"]);
		expect(lstatSync(usual()).isSymbolicLink()).toBe(true);
		expect(JSON.parse(read(at("dotfiles", "settings.json")))).toEqual({});
	});

	it("leaves alone a hook list the person wrote in a form it does not know", async () => {
		const own = '{"hooks":{"Stop":{"mine":true}}}\n';
		writeFileSync(usual(), own);
		expect((await run(["install", "--yes"])).code).toBe(1);
		expect(read(usual())).toBe(own);
	});
});

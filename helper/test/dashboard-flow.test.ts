import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity.ts";
import { main } from "../src/index.ts";
import type { ProcessRunner } from "../src/proc.ts";
import { type KeyInput, TerminalUi } from "../src/ui.ts";
import {
	type Recorded,
	type Stub,
	startStub,
	type TestDeps,
	tempHome,
	testDeps,
} from "./helpers.ts";
import { VirtualTerminal } from "./vt.ts";

/**
 * `mw-push connect` as a person sees it in a terminal, run
 * against a fake terminal: the dashboard stays at the top
 * (the installer's steps done, the helper's steps marked as they go), the
 * questions are boxed in it with the default in words, the detail scrolls
 * underneath, and the terminal is put back at the end. The activity log
 * holds exactly what a plain run's holds.
 *
 * With MW_DASHBOARD_CAPTURE=<file> the frames are written there as text.
 */

let h: { home: string; cleanup: () => void };
let stub: Stub;
let projects: string;

beforeEach(async () => {
	h = tempHome();
	stub = await startStub();
	projects = join(h.home, "Code");
	mkdirSync(join(projects, "web-app", ".git"), { recursive: true });
	mkdirSync(join(h.home, ".claude"), { recursive: true });
	let polls = 0;
	stub.respond((r: Recorded) => {
		if (r.path === "/v1/pair/submit")
			return { status: 202, body: '{"state":"pending"}' };
		if (r.path === "/v1/pair/poll") {
			polls++;
			return {
				status: 200,
				body: JSON.stringify(
					polls < 3
						? { state: "pending" }
						: {
								state: "approved",
								key_id: "mwk_new",
								device_name: "Rowan's MacBook Pro",
							},
				),
			};
		}
		return { status: 200, body: '{"ok":true,"requests":[]}' };
	});
});
afterEach(async () => {
	await stub.close();
	h.cleanup();
});

const run: ProcessRunner = async (bin) => {
	if (bin === "scutil") return { code: 0, stdout: "Rowan's MacBook Pro\n" };
	if (bin === "sw_vers") return { code: 0, stdout: "16.1\n" };
	if (bin === "git")
		return { code: 0, stdout: "git@github.com:acme/web-app.git\n" };
	return { code: 0, stdout: "" };
};

/** Keys typed by a person who answers each question as it appears. */
class Person extends EventEmitter implements KeyInput {
	raw = false;
	private answers: string[];
	private onQuestion: () => void;
	constructor(answers: string[], onQuestion: () => void) {
		super();
		this.answers = answers;
		this.onQuestion = onQuestion;
	}
	start(onData: (s: string) => void): void {
		this.onQuestion();
		const typed = this.answers.shift() ?? "";
		setTimeout(() => onData(`${typed}\r`), 0);
	}
	stop(): void {}
	setRaw(on: boolean): void {
		this.raw = on;
	}
}

type Frame = { at: string; screen: string[] };

function connectIn(vt: VirtualTerminal, answers: string[], frames: Frame[]) {
	const shot = (at: string) => frames.push({ at, screen: vt.text() });
	const keys = new Person(answers, () => shot("A question"));
	const ui = new TerminalUi({
		out: vt,
		input: keys,
		unicode: true,
		color: true,
		onInterrupt: () => {},
	});
	let sleeps = 0;
	const d: TestDeps = testDeps(h.home, undefined, {
		platform: "darwin",
		run,
		cwd: () => projects,
		uid: 501,
		openUi: () => ui,
		sleep: async () => {
			sleeps++;
			if (sleeps === 2) shot("Waiting for approval");
		},
	});
	return { d, shot, keys };
}

const argv = () => [
	"connect",
	"ABCD-2345",
	"--after-install",
	"--ingest",
	stub.origin,
	"--portal",
	"https://portal.example.test",
	"--store",
	"file",
];

describe("mw-push connect in a terminal", () => {
	it("keeps the dashboard at the top, asks in it, and puts the terminal back", async () => {
		const vt = new VirtualTerminal(100, 34);
		const frames: Frame[] = [];
		// Look in Code? y. Send these projects? y. Keep running? Enter (yes).
		const { d, shot } = connectIn(vt, ["y", "y", ""], frames);
		expect(await main(argv(), d)).toBe(0);
		shot("Finished");

		const [look, send, keep] = frames.filter((f) => f.at === "A question");
		const waiting = frames.find((f) => f.at === "Waiting for approval");
		const last = frames.at(-1) as Frame;
		const all = (f: Frame | undefined) => (f?.screen ?? []).join("\n");

		// The installer's steps first, done; the title at the top.
		expect(look?.screen[0]).toContain("Musterward · Connect this computer");
		expect(all(look)).toMatch(
			/✓ Done +Check this computer has Node\.js 24 or later/,
		);
		expect(all(look)).toMatch(/● Now +Choose which projects/);
		expect(all(look)).toContain("4 of 10 steps done");
		// Questions are boxed, say what they mean and what Enter does.
		expect(all(look)).toContain("Your answer is needed");
		expect(all(look)).toContain("Look for your projects in ~/Code?");
		expect(all(look)).toContain("Enter alone means no");
		expect(all(send)).toContain("web-app  (github.com/acme/web-app)");
		expect(all(keep)).toContain("Enter alone means yes");
		// While waiting: what the person must do next, in words.
		expect(all(waiting)).toMatch(/◐ Waiting +Wait for an admin to approve/);
		expect(all(waiting)).toMatch(
			/Next for you: In Musterward, check it shows the words "[A-Z]+-[0-9]{4}"/,
		);
		expect(all(waiting)).toMatch(/minutes? left on the code/);
		// The detail runs below the dashboard, dimmed.
		expect(vt.writes.join("")).toContain(
			"\u001b[2m  · Read this computer's name",
		);
		// At the end: every step done or skipped, the terminal put back.
		expect(all(last)).toContain("10 of 10 steps done");
		expect(all(last)).toMatch(
			/✓ Done +Keep the helper running in the background/,
		);
		expect(all(last)).toContain(
			'Next for you: Go back to Musterward: "Rowan\'s MacBook Pro" is connected',
		);
		expect(vt.top).toBe(0);
		expect(vt.bottom).toBe(33);
		expect(vt.cursorShown).toBe(true);

		const out = process.env.MW_DASHBOARD_CAPTURE;
		if (out)
			writeFileSync(
				out,
				frames
					.map(
						(f, i) =>
							`--- frame ${i + 1}: ${f.at} (100 x 34) ${"-".repeat(40)}\n${f.screen.join("\n")}\n`,
					)
					.join("\n"),
			);
	});

	it("keeps the activity log exactly as complete as a plain run", async () => {
		const summaries = () =>
			new Activity(h.home, Date.now)
				.recent(500)
				.map((e) => e.summary.replace(/[A-Z]+-[0-9]{4}/, "<phrase>"));
		const plain = testDeps(h.home, undefined, {
			platform: "darwin",
			run,
			cwd: () => projects,
			uid: 501,
			confirm: async () => true,
		});
		expect(await main(argv(), plain)).toBe(0);
		const fromPlain = summaries();
		h.cleanup();
		h = tempHome();
		projects = join(h.home, "Code");
		mkdirSync(join(projects, "web-app", ".git"), { recursive: true });
		mkdirSync(join(h.home, ".claude"), { recursive: true });
		const vt = new VirtualTerminal(100, 34);
		const { d } = connectIn(vt, ["y", "y", "y"], []);
		expect(await main(argv(), d)).toBe(0);
		expect(summaries().map((s) => s.replace(h.home, "~"))).toEqual(
			fromPlain.map((s) => s.replace(/\/[^ ]*mw-push-test-[^/ ]*/g, "~")),
		);
	});
});

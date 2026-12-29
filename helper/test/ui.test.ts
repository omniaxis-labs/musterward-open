import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
	type DashState,
	type KeyInput,
	PlainUi,
	renderDashboard,
	TerminalUi,
	textWidth,
	uiMode,
} from "../src/ui.ts";
import { VirtualTerminal } from "./vt.ts";

/**
 * The helper's terminal experience: a dashboard pinned to the top of the terminal with the steps, progress,
 * the current step and the next thing the person must decide, the detail
 * scrolling underneath; prompts boxed in the dashboard with the default in
 * words; plain, sequential output wherever a dashboard would be noise.
 */

const state = (over: Partial<DashState> = {}): DashState => ({
	title: "Connect this computer",
	tasks: [
		{ id: "a", label: "Check Node.js", state: "done" },
		{ id: "b", label: "Read this computer's name", state: "done" },
		{ id: "c", label: "Make this computer's key", state: "now" },
		{ id: "d", label: "Wait for your approval", state: "todo" },
	],
	now: "Making the key pair in the Keychain",
	next: null,
	prompt: null,
	count: null,
	input: "",
	...over,
});

class FakeKeys extends EventEmitter implements KeyInput {
	raw = false;
	started = 0;
	start(onData: (s: string) => void): void {
		this.started++;
		this.on("data", onData);
	}
	stop(): void {
		this.removeAllListeners("data");
	}
	setRaw(on: boolean): void {
		this.raw = on;
	}
	type(s: string): void {
		this.emit("data", s);
	}
}

function terminal(columns = 80, rows = 24) {
	const vt = new VirtualTerminal(columns, rows);
	const keys = new FakeKeys();
	let interrupted = 0;
	const ui = new TerminalUi({
		out: vt,
		input: keys,
		unicode: true,
		color: true,
		onInterrupt: () => {
			interrupted++;
		},
	});
	return { vt, keys, ui, interrupted: () => interrupted };
}

describe("uiMode", () => {
	const tty = { stdoutTty: true, stderrTty: true, columns: 100, rows: 30 };
	it("is a dashboard in a real terminal", () => {
		expect(uiMode({ ...tty, env: { TERM: "xterm-256color" } })).toBe(
			"dashboard",
		);
	});
	it("is plain when output is not a terminal, TERM=dumb, NO_COLOR, CI, --plain, or the window is tiny", () => {
		const env = { TERM: "xterm-256color" };
		expect(uiMode({ ...tty, stdoutTty: false, env })).toBe("plain");
		expect(uiMode({ ...tty, stderrTty: false, env })).toBe("plain");
		expect(uiMode({ ...tty, env: { TERM: "dumb" } })).toBe("plain");
		expect(uiMode({ ...tty, env: { ...env, NO_COLOR: "1" } })).toBe("plain");
		expect(uiMode({ ...tty, env: { ...env, CI: "true" } })).toBe("plain");
		expect(uiMode({ ...tty, env: { ...env, MW_PLAIN: "1" } })).toBe("plain");
		expect(uiMode({ ...tty, env, plain: true })).toBe("plain");
		expect(uiMode({ ...tty, env, rows: 10 })).toBe("plain");
		expect(uiMode({ ...tty, env, columns: 39 })).toBe("plain");
	});
	it("treats an empty NO_COLOR as unset, as the convention says", () => {
		expect(
			uiMode({ ...tty, env: { TERM: "xterm-256color", NO_COLOR: "" } }),
		).toBe("dashboard");
	});
});

describe("renderDashboard", () => {
	const text = (s: DashState, w = 80, h = 24) =>
		(renderDashboard(s, w, h, { unicode: true }) ?? []).map((l) =>
			l.map((seg) => seg[1]).join(""),
		);

	it("shows the title, each step with its state in words, progress with counts and the current step", () => {
		const t = text(state());
		expect(t[0]).toContain("Musterward");
		expect(t[0]).toContain("Connect this computer");
		expect(t).toContainEqual(expect.stringMatching(/✓ Done +Check Node\.js/));
		expect(t).toContainEqual(
			expect.stringMatching(/● Now +Make this computer's key/),
		);
		expect(t).toContainEqual(
			expect.stringMatching(/○ To do +Wait for your approval/),
		);
		expect(t.join("\n")).toMatch(/2 of 4 steps done/);
		expect(t.join("\n")).toContain("Now: Making the key pair in the Keychain");
	});

	it("says what the person must decide next", () => {
		const t = text(state({ next: 'Approve "Mac" in Musterward' }));
		expect(t.join("\n")).toContain('Next for you: Approve "Mac" in Musterward');
	});

	it("shows counts inside a step (an import)", () => {
		const t = text(
			state({ count: { done: 182, total: 401, unit: "updates" } }),
		);
		expect(t.join("\n")).toContain("182 of 401 updates");
	});

	it("draws the question's box with straight sides", () => {
		const t = text(
			state({
				prompt: {
					kind: "yesno",
					lines: [],
					question: "Go?",
					default: true,
				},
			}),
		);
		const box = t.filter((l) => /^[┌│└]/.test(l));
		expect(new Set(box.map((l) => [...l].length)).size).toBe(1);
	});

	it("boxes a question, with the default in words and the answer typed so far", () => {
		const t = text(
			state({
				prompt: {
					kind: "yesno",
					title: "Turn on live updates",
					lines: ["~/.claude/settings.json: add 7 hooks"],
					question: "Make these changes?",
					default: false,
				},
				input: "y",
			}),
		);
		const all = t.join("\n");
		expect(all).toContain("Your answer is needed");
		expect(all).toContain("Turn on live updates");
		expect(all).toContain("Make these changes?");
		expect(all).toContain("Enter alone means no");
		expect(all).toContain("Your answer: y");
		expect(t.some((l) => l.startsWith("┌") || l.startsWith(" ┌"))).toBe(true);
	});

	it("numbers the choices of a pick-one question and says what Enter alone does", () => {
		const t = text(
			state({
				prompt: {
					kind: "choose",
					title: "Choose your work file",
					lines: [],
					question: "Which file should Musterward keep in sync?",
					options: ["~/Code/web/board.json", "~/Code/api/board.json"],
					none: "none of these",
				},
			}),
			110,
		);
		const all = t.join("\n");
		expect(all).toContain("1. ~/Code/web/board.json");
		expect(all).toContain("2. ~/Code/api/board.json");
		expect(all).toContain("Enter alone means none of these");
	});

	it("never writes a line wider than the terminal", () => {
		const long = state({
			now: "x".repeat(300),
			tasks: [{ id: "a", label: "y".repeat(200), state: "now" }],
		});
		for (const l of text(long, 50)) expect(l.length).toBeLessThanOrEqual(49);
	});

	it("folds the step list on a short terminal, keeping the current and next steps", () => {
		const many = state({
			tasks: Array.from({ length: 14 }, (_, i) => ({
				id: String(i),
				label: `Step ${i + 1}`,
				state:
					i < 9
						? ("done" as const)
						: i === 9
							? ("now" as const)
							: ("todo" as const),
			})),
		});
		const t = text(many, 80, 16);
		expect(t.length).toBeLessThanOrEqual(16 - 4);
		const all = t.join("\n");
		expect(all).toContain("9 steps done");
		expect(all).toContain("Step 10");
		expect(all).toContain("Step 11");
		expect(all).toContain("9 of 14 steps done");
	});

	it("uses ASCII marks, still with words, where Unicode is not safe", () => {
		const t = (renderDashboard(state(), 80, 24, { unicode: false }) ?? []).map(
			(l) => l.map((s) => s[1]).join(""),
		);
		expect(t).toContainEqual(
			expect.stringMatching(/\[x\] Done +Check Node\.js/),
		);
		expect(t).toContainEqual(expect.stringMatching(/\[>\] Now /));
		expect(t.join("")).not.toMatch(/[✓●○┌]/);
	});
});

describe("TerminalUi", () => {
	it("keeps the dashboard at the top while the detail scrolls underneath", () => {
		const { vt, ui } = terminal(80, 24);
		ui.plan("Connect this computer", [
			{ id: "name", label: "Read this computer's name" },
			{ id: "key", label: "Make this computer's key" },
		]);
		ui.start("name", "Reading the computer's name");
		for (let i = 0; i < 60; i++) ui.log(`  · line ${i}`);
		const screen = vt.text();
		expect(screen[0]).toContain("Musterward");
		expect(screen.join("\n")).toMatch(/● Now +Read this computer's name/);
		expect(screen.join("\n")).toContain("line 59");
		expect(screen.join("\n")).not.toContain("line 0\n");
		// The log lines never overwrite the dashboard.
		const header = screen.findIndex((l) =>
			l.includes("Read this computer's name"),
		);
		expect(header).toBeGreaterThan(0);
		expect(header).toBeLessThan(8);
	});

	it("wraps a long detail line at spaces, indented, never inside a word", () => {
		const { vt, ui } = terminal(48, 24);
		ui.plan("Connect this computer", [{ id: "key", label: "Make the key" }]);
		ui.start("key");
		const line =
			"      ~/.musterward/keys/musterward (readable by you only): created; only the public key is sent";
		ui.log(line);
		const screen = vt.text();
		const rule = screen.findIndex((l) => l.startsWith("─"));
		const below = screen.slice(rule + 1).filter((l) => l.trim() !== "");
		const start = below.findIndex((l) => l.includes("~/.musterward/keys"));
		const shown = below.slice(start, start + 3);
		// Every word is whole on one screen line.
		for (const word of line.trim().split(" "))
			expect(shown.some((l) => l.split(" ").includes(word))).toBe(true);
		// The first line keeps its indent, and what follows is indented under it.
		expect(shown[0]?.startsWith("      ~/")).toBe(true);
		for (const l of shown.slice(1)) expect(l.startsWith("        ")).toBe(true);
		for (const l of shown) expect(textWidth(l.trimEnd())).toBeLessThan(48);
	});

	it("keeps a word too long for the window whole, on a line of its own", () => {
		const { vt, ui } = terminal(50, 24);
		ui.plan("Connect this computer", [{ id: "p", label: "Find projects" }]);
		ui.start("p");
		const path = "/Volumes/someone/code/project/.claude/worktrees/a-long-name";
		ui.log(`      $ git remote get-url origin   (in ${path})`);
		// Never split by the helper: it goes out in one piece, and the
		// terminal's own soft wrap keeps it one line for copying.
		const sent = vt.writes.find((w) => w.includes("/Volumes/someone"));
		expect(sent).toContain(`${path})`);
		const rows = vt.text();
		const at = rows.findIndex((l) => l.includes("(in"));
		expect(rows[at]?.trimEnd().endsWith("(in")).toBe(true);
		expect(rows[at + 1]?.startsWith(`        ${path.slice(0, 41)}`)).toBe(true);
	});

	it("leaves a log line that fits as it is, and wraps without an indent when there is no room for one", () => {
		const { vt, ui } = terminal(40, 24);
		ui.plan("Connect", [{ id: "a", label: "A" }]);
		ui.start("a");
		ui.log("  · short line");
		// At 40 columns the terminal alone would cut "gamma" in two.
		const deep = `${" ".repeat(30)}alphabet gamma delta epsilon`;
		ui.log(deep);
		const rows = vt.text();
		expect(rows.some((l) => l === "  · short line")).toBe(true);
		for (const word of deep.trim().split(" "))
			expect(rows.some((l) => l.split(" ").includes(word))).toBe(true);
	});

	it("adds no empty row for a line that is too wide only by its trailing space", () => {
		const { vt, ui } = terminal(40, 24);
		ui.plan("Connect", [{ id: "a", label: "A" }]);
		ui.start("a");
		ui.log(`${"x".repeat(39)} `);
		ui.log("after");
		const rows = vt.text();
		const at = rows.findIndex((l) => l === "x".repeat(39));
		expect(rows[at + 1]).toBe("after");
	});

	it("updates the step marks in place as steps finish", () => {
		const { vt, ui } = terminal();
		ui.plan("Turn on live updates", [
			{ id: "a", label: "Find your coding tools" },
			{ id: "b", label: "Make the changes" },
		]);
		ui.start("a");
		ui.done("a", "Claude Code");
		ui.start("b");
		const s = vt.text().join("\n");
		expect(s).toMatch(/✓ Done +Find your coding tools · Claude Code/);
		expect(s).toMatch(/● Now +Make the changes/);
		expect(s).toContain("1 of 2 steps done");
	});

	it("asks in a box in the dashboard and takes the typed answer", async () => {
		const { vt, keys, ui } = terminal();
		ui.plan("Turn on live updates", [{ id: "a", label: "Your answer" }]);
		const answer = ui.ask({
			title: "Turn on live updates",
			lines: ["~/.claude/settings.json: add hooks"],
			question: "Make these changes?",
			default: false,
		});
		expect(keys.raw).toBe(true);
		expect(vt.text().join("\n")).toContain("Enter alone means no");
		keys.type("y");
		expect(vt.text().join("\n")).toContain("Your answer: y");
		keys.type("\r");
		await expect(answer).resolves.toBe(true);
		expect(keys.raw).toBe(false);
		expect(vt.text().join("\n")).not.toContain("Your answer is needed");
	});

	it("takes the default on Enter alone, and says which answer was taken", async () => {
		const { vt, keys, ui } = terminal();
		ui.plan("Connect", [{ id: "a", label: "Keep running in the background" }]);
		const answer = ui.ask({
			question: "Keep the helper running in the background?",
			default: true,
		});
		expect(vt.text().join("\n")).toContain("Enter alone means yes");
		keys.type("\r");
		await expect(answer).resolves.toBe(true);
		expect(vt.text().join("\n")).toContain("Answered yes");
	});

	it("asks again on an answer it does not understand", async () => {
		const { vt, keys, ui } = terminal();
		ui.plan("x", [{ id: "a", label: "a" }]);
		const answer = ui.ask({ question: "Go?", default: false });
		keys.type("maybe\r");
		expect(vt.text().join("\n")).toContain("Type y or n");
		keys.type("\u007f\u007f\u007f\u007f\u007fno\r");
		await expect(answer).resolves.toBe(false);
	});

	it("picks one of a numbered list", async () => {
		const { keys, ui } = terminal();
		ui.plan("x", [{ id: "a", label: "a" }]);
		const pick = ui.choose({
			question: "Which file?",
			options: ["one.json", "two.json"],
			none: "none of these",
		});
		keys.type("2\r");
		await expect(pick).resolves.toBe(1);
		const none = ui.choose({
			question: "Which file?",
			options: ["one.json"],
			none: "none of these",
		});
		keys.type("\r");
		await expect(none).resolves.toBeNull();
	});

	it("puts the terminal back on Ctrl-C during a question", async () => {
		const { vt, keys, ui, interrupted } = terminal();
		ui.plan("x", [{ id: "a", label: "a" }]);
		const answer = ui.ask({ question: "Go?", default: false });
		keys.type("\u0003");
		await expect(answer).resolves.toBe(false);
		expect(interrupted()).toBe(1);
		expect(keys.raw).toBe(false);
		expect(vt.cursorShown).toBe(true);
		expect(vt.writes.join("")).toContain("\u001b[r");
	});

	it("redraws at the new size when the window is resized", () => {
		const { vt, ui } = terminal(100, 30);
		ui.plan("Connect this computer", [
			{ id: "a", label: "A step with a fairly long name that needs room" },
		]);
		ui.start("a");
		vt.resize(50, 20);
		for (const l of vt.text()) expect(l.length).toBeLessThanOrEqual(50);
		expect(vt.text()[0]).toContain("Musterward");
		expect(vt.bottom).toBe(19);
	});

	it("leaves the terminal as it found it on close, with the final state and what to do next", () => {
		const { vt, ui } = terminal();
		ui.plan("Connect", [{ id: "a", label: "a" }]);
		ui.start("a");
		ui.done("a");
		ui.close([
			'Connected as "Mac".',
			"See everything the helper did: mw-push activity",
		]);
		const all = vt.writes.join("");
		expect(all).toContain("\u001b[r");
		expect(vt.cursorShown).toBe(true);
		expect(vt.top).toBe(0);
		expect(vt.text().join("\n")).toContain("See everything the helper did");
		ui.close();
	});

	it("keeps every log line it is given, in order, on the screen or in the scrollback", () => {
		const { vt, ui } = terminal(80, 24);
		ui.plan("x", [{ id: "a", label: "a" }]);
		for (let i = 0; i < 5; i++) ui.log(`entry ${i}`);
		const s = vt.text().join("\n");
		for (let i = 0; i < 5; i++) expect(s).toContain(`entry ${i}`);
		expect(s.indexOf("entry 0")).toBeLessThan(s.indexOf("entry 4"));
	});
});

describe("the question box always fits the window", () => {
	const files = Array.from(
		{ length: 21 },
		(_, i) => `~/Code/project-${i + 1}/.claude/board.json`,
	);
	const pick = (ui: TerminalUi) =>
		ui.choose({
			title: "Choose your work file",
			lines: [
				"A work file is the JSON file your coding agents keep their progress in.",
			],
			question: "Which work file should Musterward bring in and keep in sync?",
			options: files,
			none: "none of these",
		});

	for (const [cols, rows] of [
		[80, 24],
		[100, 30],
		[40, 12],
	] as const)
		it(`21 files at ${cols} x ${rows}: nothing past the window, the question and the answer always shown`, async () => {
			const { vt, keys, ui } = terminal(cols, rows);
			ui.plan("Bring in past work", [
				{ id: "a", label: "Choose your work file", state: "now" },
				{ id: "b", label: "Read the work file" },
				{ id: "c", label: "Send its history" },
			]);
			const answer = pick(ui);
			const screen = vt.text().join("\n");
			const seen = [...vt.scrollback, ...vt.text()].join("\n");
			for (const l of vt.text()) expect(l.length).toBeLessThanOrEqual(cols);
			expect(screen).toMatch(/Which work file/);
			expect(screen).toMatch(/Your answer:/);
			expect(seen).toContain("1. ~/Code/project-1");
			if (vt.top > 0) {
				// The dashboard: a window of options, saying how many more.
				expect(screen).toMatch(/… \d+ more \(1 to \d+ shown\)/);
				expect(vt.bottom).toBe(rows - 1);
				expect(vt.top).toBeLessThan(rows - 1);
			}
			keys.type("21\r");
			await expect(answer).resolves.toBe(20);
		});

	it("moves the window of options with the arrow and page keys", async () => {
		const { vt, keys, ui } = terminal(80, 24);
		ui.plan("Bring in past work", [{ id: "a", label: "Choose", state: "now" }]);
		const answer = pick(ui);
		expect(vt.text().join("\n")).not.toContain("21. ~/Code/project-21");
		keys.type("\u001b[6~");
		keys.type("\u001b[6~");
		keys.type("\u001b[B");
		expect(vt.text().join("\n")).toContain("21. ~/Code/project-21");
		keys.type("\u001b[A");
		keys.type("\u001b[5~");
		keys.type("\u001b[5~");
		expect(vt.text().join("\n")).toContain("1. ~/Code/project-1/");
		keys.type("\r");
		await expect(answer).resolves.toBeNull();
	});

	it("asks in plain lines when the window shrinks below the minimum, and comes back", async () => {
		const { vt, keys, ui } = terminal(80, 24);
		ui.plan("Turn on live updates", [
			{ id: "a", label: "Your answer", state: "now" },
		]);
		const answer = ui.ask({ question: "Make these changes?", default: false });
		vt.resize(39, 11);
		expect(vt.top).toBe(0);
		expect(vt.cursorShown).toBe(true);
		const small = vt.text().join("\n");
		expect(small).toContain("Make these changes?");
		expect(small).toContain("Enter alone means no.");
		keys.type("y");
		expect(vt.text().join("\n")).toMatch(/Your answer: y/);
		vt.resize(80, 24);
		keys.type("\r");
		await expect(answer).resolves.toBe(true);
		expect(vt.top).toBeGreaterThan(0);
	});

	it("lists below an explanation the box had to cut", async () => {
		const { vt, keys, ui } = terminal(80, 16);
		ui.plan("Turn on live updates", [
			{ id: "a", label: "Your answer", state: "now" },
		]);
		const lines = Array.from(
			{ length: 12 },
			(_, i) => `change number ${i + 1}`,
		);
		const answer = ui.ask({
			lines,
			question: "Make these changes?",
			default: false,
		});
		const all = [...vt.scrollback, ...vt.text()].join("\n");
		expect(all).toMatch(/more lines, listed below/);
		expect(all).toContain("change number 12");
		keys.type("\r");
		await answer;
	});

	it("never redraws over the activity on a resize", () => {
		const { vt, ui } = terminal(80, 24);
		ui.plan("x", [{ id: "a", label: "a" }]);
		ui.log("an activity line");
		vt.resize(90, 24);
		expect(vt.writes.join("")).not.toContain("\u001b[2J");
		expect(vt.text().join("\n")).toContain("an activity line");
	});
});

describe("keys, suspend and widths", () => {
	it("starts the keys' stream before raw mode", async () => {
		const order: string[] = [];
		const keys: KeyInput = {
			start: () => order.push("start"),
			stop: () => {},
			setRaw: (on) => order.push(`raw ${on}`),
		};
		const ui = new TerminalUi({
			out: new VirtualTerminal(80, 24),
			input: keys,
			unicode: true,
			color: false,
			onInterrupt: () => {},
		});
		void ui.ask({ question: "Go?", default: false });
		expect(order).toEqual(["start", "raw true"]);
		ui.close();
	});

	it("puts the terminal back on Ctrl-Z and draws again when resumed", async () => {
		const vt = new VirtualTerminal(80, 24);
		const keys = new FakeKeys();
		let stopped = 0;
		const ui = new TerminalUi({
			out: vt,
			input: keys,
			unicode: true,
			color: false,
			onInterrupt: () => {},
			onSuspend: () => {
				stopped++;
			},
		});
		ui.plan("x", [{ id: "a", label: "a" }]);
		const answer = ui.ask({ question: "Go?", default: true });
		keys.type("\u001a");
		expect(stopped).toBe(1);
		expect(vt.top).toBe(0);
		expect(vt.cursorShown).toBe(true);
		expect(keys.raw).toBe(false);
		ui.resume();
		expect(keys.raw).toBe(true);
		expect(vt.top).toBeGreaterThan(0);
		keys.type("\r");
		await expect(answer).resolves.toBe(true);
	});

	it("counts wide characters as two columns", () => {
		expect(textWidth("ab")).toBe(2);
		expect(textWidth("山田のMac")).toBe(9);
		expect(textWidth("🚀x")).toBe(3);
		expect(textWidth("é")).toBe(1);
		const t = (
			renderDashboard(
				state({
					now: "山".repeat(100),
					tasks: [{ id: "a", label: "🚀".repeat(60), state: "now" }],
				}),
				50,
				24,
				{ unicode: true },
			) ?? []
		).map((l) => l.map((s) => s[1]).join(""));
		for (const l of t) expect(textWidth(l)).toBeLessThanOrEqual(49);
	});

	it("tells the person about --plain at the top of the activity", () => {
		const { vt, ui } = terminal();
		ui.plan("x", [{ id: "a", label: "a" }]);
		expect(vt.text().join("\n")).toContain("run again with --plain");
	});
});

describe("raw mode is off after every question", () => {
	/** Like terminalKeys() reading /dev/tty: the stream exists only while started. */
	class DevTty implements KeyInput {
		stream: { raw: boolean; onData: (s: string) => void } | null = null;
		/** Whether the terminal itself is in raw mode. */
		raw = false;
		start(onData: (s: string) => void): void {
			this.stream = { raw: this.raw, onData };
		}
		stop(): void {
			this.stream = null;
		}
		setRaw(on: boolean): void {
			if (this.stream) this.raw = on;
		}
		type(s: string): void {
			this.stream?.onData(s);
		}
	}
	const make = () => {
		const tty = new DevTty();
		let interrupted = 0;
		const ui = new TerminalUi({
			out: new VirtualTerminal(80, 24),
			input: tty,
			unicode: true,
			color: false,
			onInterrupt: () => {
				interrupted++;
			},
		});
		ui.plan("x", [{ id: "a", label: "a" }]);
		return { tty, ui, interrupted: () => interrupted };
	};

	it("after each answer, and after the command ends", async () => {
		const { tty, ui } = make();
		const a = ui.ask({ question: "Go?", default: true });
		expect(tty.raw).toBe(true);
		tty.type("\r");
		await a;
		expect(tty.raw).toBe(false);
		const b = ui.choose({ question: "Which?", options: ["one"], none: "none" });
		expect(tty.raw).toBe(true);
		tty.type("1\r");
		await b;
		expect(tty.raw).toBe(false);
		ui.close();
		expect(tty.raw).toBe(false);
	});

	it("after Ctrl-C in a question", async () => {
		const { tty, ui, interrupted } = make();
		const a = ui.ask({ question: "Go?", default: true });
		tty.type("\u0003");
		await a;
		expect(interrupted()).toBe(1);
		expect(tty.raw).toBe(false);
	});

	it("when the command ends with a question still open", () => {
		const { tty, ui } = make();
		void ui.ask({ question: "Go?", default: true });
		expect(tty.raw).toBe(true);
		ui.close();
		expect(tty.raw).toBe(false);
	});
});

describe("PlainUi", () => {
	const plain = (answers: boolean[] = []) => {
		const lines: string[] = [];
		const asked: string[] = [];
		const ui = new PlainUi({
			err: (l) => lines.push(l),
			confirm: async (q) => {
				asked.push(q);
				return answers.shift() ?? false;
			},
		});
		return { lines, asked, ui };
	};

	it("lists the steps first, then says each one as it starts and ends, in order", () => {
		const { lines, ui } = plain();
		ui.plan("Turn on live updates", [
			{ id: "a", label: "Find your coding tools" },
			{ id: "b", label: "Make the changes" },
		]);
		ui.start("a");
		ui.log("  · Found Claude Code");
		ui.done("a");
		ui.start("b");
		ui.fail("b", "a file was not valid JSON");
		expect(lines).toEqual([
			"Musterward · Turn on live updates",
			"This takes 2 steps:",
			"  1. Find your coding tools",
			"  2. Make the changes",
			"Step 1 of 2: Find your coding tools",
			"  · Found Claude Code",
			"  Done: Find your coding tools",
			"Step 2 of 2: Make the changes",
			"  Failed: Make the changes (a file was not valid JSON)",
		]);
		expect(lines.join("\n")).not.toContain("\u001b");
	});

	it("asks with the question set apart, the default in words, and the reader's answer", async () => {
		const { lines, asked, ui } = plain([true]);
		const a = await ui.ask({
			title: "Turn on live updates",
			lines: ["~/.claude/settings.json: add hooks"],
			question: "Make these changes?",
			default: false,
		});
		expect(a).toBe(true);
		expect(lines).toContain("Your answer is needed: Turn on live updates");
		expect(lines).toContain("  ~/.claude/settings.json: add hooks");
		expect(asked[0]).toBe(
			"Make these changes? Type y for yes or n for no, then press Enter. Enter alone means no. ",
		);
	});

	it("says there is nobody to ask when there is no terminal to read from", async () => {
		const lines: string[] = [];
		const ui = new PlainUi({ err: (l) => lines.push(l) });
		await expect(
			ui.ask({ question: "Go?", default: true }),
		).resolves.toBeNull();
	});

	it("says what the person must do next, once per change", () => {
		const { lines, ui } = plain();
		ui.next("Approve it in Musterward");
		ui.next("Approve it in Musterward");
		ui.next(null);
		expect(lines.filter((l) => l.startsWith("Next for you"))).toEqual([
			"Next for you: Approve it in Musterward",
		]);
	});
});

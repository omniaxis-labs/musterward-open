/**
 * Events for the tests: every kind the helper sends, at its limits, and the
 * ways each can be wrong.
 */

export const now = Date.now();
export const at = (ms: number) =>
	new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

export const base = (over: Record<string, unknown> = {}) => ({
	event_id: "01900000-0000-7000-8000-000000000001",
	occurred_at: at(now),
	kind: "workstream.update",
	workstream: "checkout-port",
	source: { tool: "cli", session: "" },
	data: { stage: "development", status: "on_track" },
	...over,
});

const heartbeat = (over: Record<string, unknown> = {}) =>
	base({ kind: "session.heartbeat", data: {}, ...over });

/** A coding session's moment. */
const status = (over: Record<string, unknown> = {}) =>
	base({
		kind: "session.status",
		source: { tool: "claude-code", session: "" },
		data: { moment: "turn" },
		...over,
	});

/** The owner's questions. */
export const opts = (n = 2, recommended = 0) =>
	Array.from({ length: n }, (_, i) => ({
		key: "abcd"[i],
		label: `Option ${i + 1}`,
		description: i === 0 ? "" : `Why ${i + 1}`,
		recommended: i === recommended,
	}));
export const question = (data: Record<string, unknown> = {}) =>
	base({
		kind: "agent.question",
		source: { tool: "claude-code", session: "s-1" },
		data: {
			prompt: "Which payment path should checkout use?",
			problem: "Two paths exist and only one has tests.",
			options: opts(),
			...data,
		},
	});
const QID = "01900000-0000-7000-8000-0000000000aa";
const withdrawn = (data: Record<string, unknown> = {}) =>
	base({
		kind: "agent.question_withdrawn",
		data: { question_id: QID, reason: "answered_at_computer", ...data },
	});
/** The agent's reply to the owner's request for more context. */
const RID = "01970000-0000-7000-8000-00000000c0de";
export const contextReply = (data: Record<string, unknown> = {}) =>
	base({
		kind: "agent.question_context",
		source: { tool: "claude-code", session: "s-1" },
		data: {
			request_id: RID,
			context: "Only the tested path has a refund flow.",
			...data,
		},
	});

/** A train: a set of changes merged together. */
export const trainEvent = (
	data: Record<string, unknown> = {},
	over: Record<string, unknown> = {},
) =>
	base({
		kind: "train.registered",
		workstream: "train-spring-sale",
		source: { tool: "gate", session: "" },
		repository: "github.com/acme/web-app",
		data: {
			train: "train/spring-sale",
			pr: 126,
			head_sha: "a".repeat(40),
			...data,
		},
		...over,
	});

/** Events this client sends; a receiver must take every one. */
export const valid: unknown[] = [
	base(),
	heartbeat(),
	heartbeat({ source: { tool: "codex", session: "thread-1" } }),
	heartbeat({ source: { tool: "claude-code", session: "s".repeat(120) } }),
	heartbeat({ source: { tool: "cli", session: "cli-1" } }),
	heartbeat({ source: { tool: "gate", session: "nightly checks" } }),
	base({ source: { tool: "codex", session: "x".repeat(120) } }),
	// The longest of every text field together.
	base({
		source: { tool: "claude-code", session: "s".repeat(120) },
		data: {
			stage: "testing",
			status: "on_track",
			title: "t".repeat(120),
			note: "n".repeat(600),
		},
	}),
	base({ data: { stage: "testing", status: "blocked", title: "Ab" } }),
	base({ data: { stage: "delivered", status: "done", note: "" } }),
	base({
		data: { stage: "planning", status: "paused", note: "n".repeat(600) },
	}),
	base({
		data: { stage: "design", status: "waiting_owner", title: "  Spaced  " },
	}),
	base({
		data: { stage: "design", status: "not_started", title: "Zero​width" },
	}),
	base({
		data: { stage: "design", status: "on_track", note: "ﬁ ligature, café" },
	}),
	// Every field the board importer sends, at their longest.
	base({
		occurred_at: "2026-11-02T05:00:00.123Z",
		data: {
			stage: "development",
			status: "waiting_owner",
			title: "Checkout port",
			programme: "p".repeat(120),
			next: "x".repeat(300),
			owner_action: "o".repeat(300),
			note: "Merged.",
			branch: "b".repeat(200),
			pr: 15,
			migrations: ["20261102050000", "20261102050001"],
		},
	}),
	base({
		data: {
			stage: "testing",
			status: "on_track",
			next: "",
			owner_action: "",
			branch: "",
			migrations: [],
		},
	}),
	base({ occurred_at: "2000-01-01T00:00:00Z" }),
	base({ occurred_at: at(now + 4 * 60_000) }),
	base({ workstream: "a" }),
	base({ workstream: `a${"b".repeat(62)}` }),
	// The repository the agent works in.
	base({ repository: "github.com/acme/web-app" }),
	heartbeat({ repository: "gitlab.example.test/group/sub/proj" }),
	status(),
	status({ data: { moment: "start", title: "Helper dashboard" } }),
	status({
		repository: "github.com/acme/web-app",
		data: {
			moment: "end",
			title: "t".repeat(120),
			branch: "b".repeat(200),
		},
	}),
	status({ source: { tool: "codex", session: "thread-1" } }),
	question(),
	question({ options: opts(4, 3) }),
	// Every field at its longest.
	question({
		prompt: "p".repeat(300),
		problem: "q".repeat(600),
		impact: "i".repeat(600),
		positive: "+".repeat(400),
		negative: "-".repeat(400),
		options: opts(4).map((o) => ({
			...o,
			label: "l".repeat(80),
			description: "d".repeat(200),
		})),
		safe_option: "d",
		urgency: "blocking",
		wait_minutes: 4320,
	}),
	question({ impact: "", positive: "", negative: "", safe_option: null }),
	question({ urgency: "normal", wait_minutes: 5, safe_option: "a" }),
	question({ prompt: "  Spaced  ", problem: "ﬁ" }),
	{ ...question(), repository: "github.com/acme/web-app" },
	withdrawn(),
	withdrawn({ reason: "no_longer_needed" }),
	contextReply(),
	contextReply({ context: "c".repeat(1500) }),
	contextReply({ context: "  Spaced ﬁ  " }),
	{ ...contextReply(), repository: "github.com/acme/web-app" },
	contextReply({ request_id: "0b9e4d1c-2f3a-4b5c-8d6e-7f8091a2b3c4" }),
	trainEvent(),
	trainEvent({ pr: undefined }),
	trainEvent({ train: "T_1.2-x" }, { source: { tool: "cli", session: "" } }),
];

/** Events the client refuses, as a receiver does. */
export const invalid: unknown[] = [
	null,
	[],
	"x",
	{},
	base({ event_id: "01900000-0000-4000-8000-000000000001" }),
	base({ event_id: "01900000-0000-7000-8000-00000000000A" }),
	base({ occurred_at: "1999-12-31T23:59:59Z" }),
	base({ occurred_at: at(now + 6 * 60_000) }),
	base({ occurred_at: "2026-11-02T05:00:00+01:00" }),
	base({ occurred_at: "yesterday" }),
	base({ workstream: "Checkout" }),
	base({ workstream: "-x" }),
	base({ workstream: `a${"b".repeat(63)}` }),
	base({ kind: "made.up" }),
	trainEvent({ head_sha: "a".repeat(39) }),
	trainEvent({ head_sha: "A".repeat(40) }),
	trainEvent({ train: "-starts-badly" }),
	trainEvent({ train: "has space" }),
	trainEvent({ pr: 0 }),
	trainEvent({ note: "extra" }),
	trainEvent({}, { repository: undefined }),
	base({ source: { tool: "browser", session: "" } }),
	base({ source: { tool: "cli" } }),
	base({ source: { tool: "cli", session: "s".repeat(121) } }),
	base({ source: { tool: "cli", session: "", cwd: "/x" } }),
	base({ data: { stage: "shipping", status: "on_track" } }),
	base({ data: { stage: "testing", status: "fine" } }),
	base({ data: { stage: "testing" } }),
	base({ data: { stage: "testing", status: "done", title: "x" } }),
	base({ data: { stage: "testing", status: "done", title: "t".repeat(121) } }),
	base({ data: { stage: "testing", status: "done", title: "​​A" } }),
	base({ data: { stage: "testing", status: "done", note: "n".repeat(601) } }),
	base({ data: { stage: "testing", status: "done", diff: "+x" } }),
	base({ data: { stage: "testing", status: "done", note: 7 } }),
	base({ data: { stage: "testing", status: "done", programme: "p" } }),
	base({ data: { stage: "testing", status: "done", next: "x".repeat(301) } }),
	base({
		data: { stage: "testing", status: "done", owner_action: "o".repeat(301) },
	}),
	base({ data: { stage: "testing", status: "done", branch: "b".repeat(201) } }),
	base({ data: { stage: "testing", status: "done", pr: 0 } }),
	base({ data: { stage: "testing", status: "done", pr: 1.5 } }),
	base({ data: { stage: "testing", status: "done", pr: "15" } }),
	base({ data: { stage: "testing", status: "done", migrations: ["0012"] } }),
	base({ data: { stage: "testing", status: "done", migrations: "x" } }),
	base({
		data: {
			stage: "testing",
			status: "done",
			migrations: Array.from({ length: 51 }, () => "20261102050000"),
		},
	}),
	heartbeat({ data: { stage: "testing" } }),
	status({ data: {} }),
	status({ data: { moment: "pause" } }),
	status({ data: { moment: "turn", title: "x" } }),
	status({ data: { moment: "turn", title: "t".repeat(121) } }),
	status({ data: { moment: "turn", branch: "b".repeat(201) } }),
	status({ data: { moment: "turn", stage: "testing" } }),
	status({ data: { moment: "turn", status: "blocked" } }),
	// A remote as typed is not a normalised repository.
	base({ repository: "ssh://host.test/acme/web-app.git" }),
	base({ repository: "GitHub.com/acme/web-app" }),
	base({ repository: "github.com" }),
	base({ repository: 7 }),
	base({ repository: `github.com/${"a".repeat(300)}` }),
	{ ...base(), extra: 1 },
	question({ prompt: "p" }),
	question({ prompt: "p".repeat(301) }),
	question({ problem: "" }),
	question({ problem: undefined }),
	question({ problem: "q".repeat(601) }),
	question({ impact: "i".repeat(601) }),
	question({ positive: "+".repeat(401) }),
	question({ negative: "-".repeat(401) }),
	question({ options: opts(1) }),
	question({ options: [...opts(4), { ...opts(1)[0], key: "e" }] }),
	question({ options: opts(2, 5) }),
	question({ options: opts(2).map((o) => ({ ...o, recommended: true })) }),
	question({ options: [opts(2)[1], opts(2)[0]] }),
	question({ options: opts(2).map((o) => ({ ...o, label: "" })) }),
	question({ options: opts(2).map((o) => ({ ...o, label: "l".repeat(81) })) }),
	question({
		options: opts(2).map((o) => ({ ...o, description: "d".repeat(201) })),
	}),
	question({ options: opts(2).map(({ description: _, ...o }) => o) }),
	question({ options: opts(2).map((o) => ({ ...o, recommended: "yes" })) }),
	question({ options: opts(2).map((o) => ({ ...o, extra: 1 })) }),
	question({ safe_option: "c" }),
	question({ safe_option: "z" }),
	question({ urgency: "now" }),
	question({ wait_minutes: 4 }),
	question({ wait_minutes: 4321 }),
	question({ wait_minutes: 10.5 }),
	question({ multi_select: true }),
	withdrawn({ question_id: "not-an-id" }),
	withdrawn({ reason: "bored" }),
	withdrawn({ extra: 1 }),
	base({
		kind: "agent.question_withdrawn",
		data: { reason: "no_longer_needed" },
	}),
	contextReply({ request_id: "not-an-id" }),
	contextReply({ request_id: 7 }),
	contextReply({ context: "" }),
	contextReply({ context: "   " }),
	contextReply({ context: "c".repeat(1501) }),
	contextReply({ context: 7 }),
	contextReply({ extra: 1 }),
	base({ kind: "agent.question_context", data: { context: "x" } }),
	base({ kind: "agent.question_context", data: { request_id: RID } }),
];

const a36 = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const secret = `x ghp_${a36}`;
const done = (over: Record<string, unknown>) =>
	base({ data: { stage: "testing", status: "done", ...over } });

/** Valid events with a secret-shaped value (made up), and the field it is in. */
export const secretEvents: { field: string; event: unknown }[] = [
	{ field: "note", event: done({ note: secret }) },
	{ field: "title", event: done({ title: `AKIA${"ABCDEFGH12345678"}` }) },
	{
		field: "session",
		event: base({
			source: { tool: "cli", session: `whsec_${"abcdEFGH12345678"}` },
		}),
	},
	{ field: "next", event: done({ next: secret }) },
	{ field: "owner_action", event: done({ owner_action: `ghp_${a36}` }) },
	{ field: "branch", event: done({ branch: `ghp_${a36}` }) },
	{ field: "prompt", event: question({ prompt: secret }) },
	{ field: "problem", event: question({ problem: secret }) },
	{ field: "impact", event: question({ impact: secret }) },
	{ field: "positive", event: question({ positive: secret }) },
	{ field: "negative", event: question({ negative: secret }) },
	{
		field: "options.1.label",
		event: question({
			options: opts(2).map((o, i) => (i ? { ...o, label: secret } : o)),
		}),
	},
	{
		field: "options.0.description",
		event: question({
			options: opts(2).map((o, i) => (i ? o : { ...o, description: secret })),
		}),
	},
	{ field: "context", event: contextReply({ context: secret }) },
];

/** Git remotes, and each in the one spelling the helper sends (or null). */
export const REMOTES: [remote: string, repository: string | null][] = [
	["git@github.com:Acme/Web-App.git", "github.com/acme/web-app"],
	["https://github.com/acme/web-app", "github.com/acme/web-app"],
	["ssh://git@github.com:22/acme/web-app.git", "github.com/acme/web-app"],
	[
		`https://${"user:token"}@github.com/acme/web-app.git`,
		"github.com/acme/web-app",
	],
	[
		"git+https://git.example.test/group/sub/proj.git",
		"git.example.test/group/sub/proj",
	],
	["git@github.com-work:acme/web-app.git", "github.com/acme/web-app"],
	[
		"git@ssh.dev.azure.com:v3/org/project/repo",
		"dev.azure.com/org/project/_git/repo",
	],
	["/srv/me/code/repo", null],
	["file:///srv/me/code/repo", null],
	["C:\\code\\repo", null],
	["https://github.com/a/../b", null],
	["", null],
];

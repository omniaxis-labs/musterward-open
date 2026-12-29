import type { Stored } from "./store.ts";

/**
 * The read-only board: one row per workstream with its latest event. Plain
 * HTML with no script, every value escaped. Times are UTC, 24-hour, because
 * the receiver cannot know where its readers are.
 */

const ESCAPES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

export function escapeHtml(value: unknown): string {
	return String(value ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

function utc(iso: string): string {
	const t = Date.parse(iso);
	if (!Number.isFinite(t)) return "";
	return `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

type Row = {
	workstream: string;
	repository: string;
	stage: string;
	status: string;
	note: string;
	tool: string;
	at: string;
};

export function latestByWorkstream(rows: readonly Stored[]): Row[] {
	const out = new Map<string, Row>();
	for (const { event } of rows) {
		const prev = out.get(event.workstream);
		if (prev && Date.parse(prev.at) > Date.parse(event.occurred_at)) continue;
		const d = event.data;
		out.set(event.workstream, {
			workstream: event.workstream,
			repository: event.repository ?? prev?.repository ?? "",
			stage: typeof d.stage === "string" ? d.stage : (prev?.stage ?? ""),
			status:
				event.kind === "agent.question"
					? "waiting_owner"
					: typeof d.status === "string"
						? d.status
						: event.kind === "session.status"
							? `session ${String(d.moment)}`
							: (prev?.status ?? ""),
			note:
				event.kind === "agent.question"
					? String(d.prompt ?? "")
					: typeof d.note === "string"
						? d.note
						: (prev?.note ?? ""),
			tool: event.source.tool,
			at: event.occurred_at,
		});
	}
	return [...out.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function renderBoard(rows: readonly Stored[]): string {
	const latest = latestByWorkstream(rows);
	const body =
		latest.length === 0
			? `<p>No events yet. Point a sender at <code>/v1/events</code> and they appear here.</p>`
			: `<table>
<caption>Latest event for each workstream, newest first</caption>
<thead><tr><th scope="col">Workstream</th><th scope="col">Repository</th><th scope="col">Stage</th><th scope="col">Status</th><th scope="col">Note</th><th scope="col">Agent</th><th scope="col">When</th></tr></thead>
<tbody>
${latest
	.map(
		(r) =>
			`<tr><th scope="row">${escapeHtml(r.workstream)}</th><td>${escapeHtml(r.repository)}</td><td>${escapeHtml(r.stage)}</td><td>${escapeHtml(r.status.replace(/_/g, " "))}</td><td>${escapeHtml(r.note)}</td><td>${escapeHtml(r.tool)}</td><td><time datetime="${escapeHtml(r.at)}">${escapeHtml(utc(r.at))}</time></td></tr>`,
	)
	.join("\n")}
</tbody>
</table>`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>Reference receiver</title>
<style>
:root { color-scheme: light dark; --fg: #1b1f24; --bg: #ffffff; --muted: #57606a; --line: #d0d7de; }
@media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --bg: #0d1117; --muted: #9da7b3; --line: #30363d; } }
body { font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); margin: 0; padding: 1rem; }
h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
p.label { color: var(--muted); margin: 0 0 1rem; }
.wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; min-width: 40rem; }
caption { text-align: left; color: var(--muted); padding-bottom: 0.5rem; }
th, td { text-align: left; vertical-align: top; padding: 0.5rem; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
</style>
</head>
<body>
<main>
<h1>Reference receiver</h1>
<p class="label">Reference, single team, hobby use. Refreshes every 15 seconds.</p>
<div class="wrap">${body}</div>
</main>
</body>
</html>
`;
}

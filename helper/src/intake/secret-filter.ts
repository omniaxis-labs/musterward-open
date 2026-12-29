import type { MwEvent } from "../event.ts";
import { cleanText } from "./text.ts";

interface Rule {
	name: string;
	re: RegExp;
	// Rules that also run on the scan-only copy (marks and whitespace removed).
	collapsed: boolean;
	// Checked on the cleaned text before scanRe runs: the prefix must start a
	// token there, since the scan copy has lost the word boundaries.
	scanGate?: RegExp;
	// Pattern for the scan copy when it differs from `re`.
	scanRe?: RegExp;
	// Rules that run only on the cleaned text.
	cleanedOnly?: boolean;
}

// Each rule is anchored on a provider prefix so ordinary words do not match.
const RULES: readonly Rule[] = [
	{
		name: "aws-access-key",
		re: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/,
		// Whitespace removal glues a preceding word on, so the scan copy drops
		// the left boundary and requires exactly 16 characters after AKIA.
		scanRe: /AKIA[A-Z0-9]{16}(?![A-Z0-9])/,
		collapsed: true,
	},
	{ name: "github-token", re: /gh[pousr]_[A-Za-z0-9]{36}/, collapsed: true },
	{ name: "github-pat", re: /github_pat_[A-Za-z0-9_]{22,}/, collapsed: true },
	{
		name: "stripe-live-key",
		re: /(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{16,}/,
		scanGate: /(?<![A-Za-z0-9_])[sr]k_live_/,
		scanRe: /[sr]k_live_[A-Za-z0-9]{16,}/,
		collapsed: true,
	},
	{
		name: "webhook-secret",
		re: /(?<![A-Za-z0-9])whsec_[A-Za-z0-9]{16,}/,
		scanGate: /(?<![A-Za-z0-9_])whsec_/,
		scanRe: /whsec_[A-Za-z0-9]{16,}/,
		collapsed: true,
	},
	{ name: "slack-token", re: /xox[baprs]-[A-Za-z0-9-]{8,}/, collapsed: true },
	{ name: "private-key-block", re: /-----BEGIN/, collapsed: true },
	{
		name: "connection-string",
		re: /postgres(?:ql)?:\/\/[^\s:/@]+:[^\s@]+@/i,
		collapsed: false,
		cleanedOnly: true,
	},
	{
		name: "jwt",
		re: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
		collapsed: true,
	},
	// Shapes the helper's own log could carry.
	{
		name: "credential-url",
		re: /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
		collapsed: false,
		cleanedOnly: true,
	},
	{
		name: "bearer-token",
		re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/,
		collapsed: false,
		cleanedOnly: true,
	},
	{
		name: "stripe-test-key",
		re: /(?<![A-Za-z0-9])[sr]k_test_[A-Za-z0-9]{16,}/,
		scanGate: /(?<![A-Za-z0-9_])[sr]k_test_/,
		scanRe: /[sr]k_test_[A-Za-z0-9]{16,}/,
		collapsed: true,
	},
	{
		name: "aws-secret-key",
		re: /aws_?secret_?access_?key["'\s]*[=:]\s*["']?[A-Za-z0-9/+]{40}/i,
		collapsed: false,
		cleanedOnly: true,
	},
	{
		name: "google-api-key",
		re: /AIza[0-9A-Za-z_-]{35}/,
		collapsed: true,
	},
	{
		name: "openssh-private-key",
		re: /PRIVATE KEY-----/,
		collapsed: true,
	},
	// The keys a computer running Claude Code or Codex is
	// likeliest to hold, and two common package and code-host tokens.
	{
		name: "anthropic-key",
		re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/,
		scanGate: /(?<![A-Za-z0-9_])sk-ant-/,
		scanRe: /sk-ant-[A-Za-z0-9_-]{20,}/,
		collapsed: true,
	},
	{
		name: "openai-key",
		re: /(?<![A-Za-z0-9-])sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/,
		collapsed: false,
		cleanedOnly: true,
	},
	{
		name: "gitlab-token",
		re: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/,
		scanGate: /(?<![A-Za-z0-9_])glpat-/,
		scanRe: /glpat-[A-Za-z0-9_-]{20,}/,
		collapsed: true,
	},
	{
		name: "node-package-token",
		re: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}/,
		scanGate: /(?<![A-Za-z0-9_])npm_/,
		scanRe: /npm_[A-Za-z0-9]{36}/,
		collapsed: true,
	},
];

/**
 * Values given by a secret-sounding name, in a command line or a setting:
 * `API_KEY=...`, `DB_PASSWORD="..."`, `--password x`, `--token=x`.
 * Only the value is hidden. These redact; they do not refuse
 * an event (a name alone says nothing about the value).
 */
const NAMED_VALUE =
	/\b([A-Za-z0-9_]*(?:SECRET|PASSWORD|PASSWD|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?)[A-Za-z0-9_]*)=(?!\[not shown\])("[^"]*"|'[^']*'|[^\s"']+)/gi;
const SECRET_FLAG =
	/(--(?:password|passwd|token|secret|api-key|apikey|access-token|auth-token|client-secret)(?:=|\s+))(?!\[not shown\])("[^"]*"|'[^']*'|[^\s"']+)/gi;

/**
 * The text with every secret-shaped part replaced by "[not shown]"; when a
 * secret shows only in the scan copy (split by spaces or marks), the whole
 * text is replaced. Used on what is stored for people to read (the
 * connected computers' activity log), never to let an event through.
 */
export function redactSecrets(s: string): string {
	// A user and password in any address go first, keeping the address.
	let out = cleanText(s).replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1");
	// A private key is never kept in part.
	const first = findSecret(out);
	if (first === "private-key-block" || first === "openssh-private-key")
		return "[not shown]";
	for (const r of RULES)
		out = out.replace(
			new RegExp(r.re.source, `${r.re.flags.replace("g", "")}g`),
			"[not shown]",
		);
	out = out
		.replace(NAMED_VALUE, "$1=[not shown]")
		.replace(SECRET_FLAG, "$1[not shown]");
	return findSecret(out) === null ? out : "[not shown]";
}

const HIDDEN_FIELD =
	/signature|private|seed|secret|password|token|authorization|cookie/i;

/**
 * A copy of a JSON value fit to keep: a field whose name says signature
 * becomes "signed", one that names a private key, secret, password, token,
 * authorisation or cookie becomes "[not shown]", and every string goes
 * through redactSecrets. So does every key: a key that carries
 * a secret becomes "[not shown]" (numbered when there are several).
 */
export function redactDeep(v: unknown, depth = 0): unknown {
	if (depth > 8) return "[too deep]";
	if (typeof v === "string") return redactSecrets(v);
	if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1));
	if (typeof v === "object" && v !== null) {
		const out: Record<string, unknown> = {};
		let hidden = 0;
		for (const [raw, x] of Object.entries(v as Record<string, unknown>)) {
			let k = raw;
			if (redactSecrets(raw) !== raw) {
				hidden += 1;
				k = hidden === 1 ? "[not shown]" : `[not shown ${hidden}]`;
			}
			if (/signature/i.test(k)) out[k] = "signed";
			else if (HIDDEN_FIELD.test(k)) out[k] = "[not shown]";
			else out[k] = redactDeep(x, depth + 1);
		}
		return out;
	}
	return v;
}

// Short form, for a key split by spaces (for example "sk_live_ 12 34").
// Applied to the scan-only copy only.
const SHORT_STRIPE = {
	name: "stripe-live-key",
	re: /(?<![A-Za-z0-9])sk_live_\d{4,}/,
} as const;

/**
 * Returns the name of the first rule that matches, never the matched text.
 * Runs on the cleaned text and on a scan-only copy that also drops combining
 * marks and all whitespace.
 */
export function findSecret(s: string): string | null {
	const cleaned = cleanText(s);
	for (const r of RULES) if (r.re.test(cleaned)) return r.name;
	const scan = cleaned
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.replace(/\s+/gu, "");
	for (const r of RULES)
		if (
			r.collapsed &&
			(!r.scanGate || r.scanGate.test(cleaned)) &&
			(r.scanRe ?? r.re).test(scan)
		)
			return r.name;
	return SHORT_STRIPE.re.test(scan) ? SHORT_STRIPE.name : null;
}

/** Scans every free-text or identifier field of a parsed event. */
export function findSecretInEvent(event: MwEvent): string | null {
	// Not every kind names a workstream or has free text.
	const values: string[] = [
		"workstream" in event ? event.workstream : "",
		event.source.session,
	];
	if (event.kind === "workstream.update") {
		const d = event.data;
		for (const v of [
			d.title,
			d.programme,
			d.next,
			d.owner_action,
			d.note,
			d.branch,
			d.doc,
		])
			if (v !== undefined) values.push(v);
		if (d.migrations) values.push(...d.migrations);
	}
	if (event.kind === "agent.question") {
		const d = event.data;
		for (const v of [d.prompt, d.problem, d.impact, d.positive, d.negative])
			if (v !== undefined) values.push(v);
		for (const o of d.options) values.push(o.label, o.description);
	}
	// The agent's reply to a request for more context.
	if (event.kind === "agent.question_context") values.push(event.data.context);
	// A train's own name.
	if (event.kind === "train.registered") values.push(event.data.train);
	for (const v of values) {
		const hit = findSecret(v);
		if (hit) return hit;
	}
	return null;
}

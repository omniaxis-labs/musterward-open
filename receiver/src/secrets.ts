/**
 * Refuses an event whose text looks like a credential. The sender's helper
 * already removes such values before it signs; this is the receiver's own
 * second look, so a sender that skipped it cannot fill the store with keys.
 * Each rule is anchored on a well-known prefix or shape, so ordinary words
 * do not match. The list is deliberately short and public: add rules for the
 * credentials your own tools use.
 */

const RULES: readonly { name: string; re: RegExp }[] = [
	{
		name: "cloud-access-key",
		re: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/,
	},
	{ name: "git-host-token", re: /gh[pousr]_[A-Za-z0-9]{36}/ },
	{ name: "git-host-fine-token", re: /github_pat_[A-Za-z0-9_]{22,}/ },
	{
		name: "payment-live-key",
		re: /(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{16,}/,
	},
	{ name: "webhook-secret", re: /(?<![A-Za-z0-9])whsec_[A-Za-z0-9]{16,}/ },
	{ name: "chat-token", re: /xox[abpors]-[A-Za-z0-9-]{10,}/ },
	{ name: "private-key-block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
	{
		name: "jwt",
		re: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
	},
	{
		name: "url-credentials",
		re: /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i,
	},
	{
		name: "assigned-secret",
		re: /\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["']?[^\s"']{8,}/i,
	},
];

/** The name of the first rule any string in `value` matches, or null. */
export function findSecret(value: unknown): string | null {
	const seen = new Set<unknown>();
	const walk = (v: unknown): string | null => {
		if (typeof v === "string") {
			const squeezed = v.normalize("NFKC");
			for (const r of RULES) if (r.re.test(squeezed)) return r.name;
			return null;
		}
		if (typeof v !== "object" || v === null || seen.has(v)) return null;
		seen.add(v);
		for (const child of Array.isArray(v) ? v : Object.values(v)) {
			const hit = walk(child);
			if (hit) return hit;
		}
		return null;
	};
	return walk(value);
}

/**
 * A git remote in one spelling, so the same repository matches whichever
 * way it was cloned: host and path, lowercase,
 * with no scheme, user, password, port or trailing `.git`. For example
 * the SSH and HTTPS remotes of github.com's acme/Web-App are both
 * `github.com/acme/web-app`. (No address is written out here: the helper's
 * source names no address it could send to.)
 *
 * The helper normalises before sending, and the server checks the result
 * again. A local path, a file URL or
 * anything that does not look like a remote is null: it is never sent.
 */

/** The normalised form: host, then one to eight path parts. */
export const REPOSITORY =
	/^[a-z0-9][a-z0-9.-]{0,252}(\/[a-z0-9._~-]{1,100}){1,8}$/;
export const REPOSITORY_MAX = 300;

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// user@host:path (scp-like), never host:/path with a drive letter or slash.
const SCP = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)([^\s]+)$/;

export function normaliseRepository(remote: string): string | null {
	let s = typeof remote === "string" ? remote.trim() : "";
	if (s === "" || s.length > 1000) return null;
	if (s.startsWith("git+")) s = s.slice(4);
	// A dot part is refused as written, before a URL parser resolves it.
	if (/(^|[/:])\.{1,2}(\/|$)/.test(s)) return null;
	let host: string;
	let path: string;
	if (SCHEME.test(s)) {
		let u: URL;
		try {
			u = new URL(s);
		} catch {
			return null;
		}
		if (u.protocol === "file:") return null;
		host = u.hostname;
		path = u.pathname;
		if (u.search !== "" || u.hash !== "") return null;
	} else {
		const m = SCP.exec(s);
		if (!m?.[1] || !m[2]) return null;
		// A single letter before the colon is a Windows drive, not a host.
		if (m[1].length === 1) return null;
		host = m[1];
		path = m[2];
	}
	path = path
		.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "");
	host = host.toLowerCase();
	// An SSH host alias for a second account (github.com-work) is the same
	// service.
	const alias = /^(github\.com|gitlab\.com|bitbucket\.org)-[a-z0-9_.-]+$/.exec(
		host,
	);
	if (alias?.[1]) host = alias[1];
	// Azure DevOps over SSH (ssh.dev.azure.com:v3/org/project/repo) is the
	// same repository as its HTTPS address (dev.azure.com/org/project/_git/repo).
	const azure = /^v3\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(path);
	if (host === "ssh.dev.azure.com" && azure) {
		host = "dev.azure.com";
		path = `${azure[1]}/${azure[2]}/_git/${azure[3]}`;
	}
	const out = `${host}/${path}`.toLowerCase();
	if (out.split("/").some((part) => part === "." || part === "..")) return null;
	return out.length <= REPOSITORY_MAX && REPOSITORY.test(out) ? out : null;
}

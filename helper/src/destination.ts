import { readConfig } from "./config.ts";
import type { Deps } from "./index.ts";
import { ingestUrl } from "./sign.ts";

/**
 * Where updates go, and which place a key and a waiting update belong to.
 *
 * MW_INGEST_ORIGIN wins over the place `connect` saved. It can be set by
 * accident, or by someone else, so it never takes with it what belongs to
 * the saved place: the saved key does not sign for another address, and an
 * update waiting in the spool goes only to the address it was queued for.
 */

type From = Pick<Deps, "home" | "env">;

/** MW_INGEST_ORIGIN, else the origin `connect` saved. */
export function ingestOrigin(d: From): string | undefined {
	return d.env.MW_INGEST_ORIGIN || readConfig(d.home).ingest_origin;
}

const bare = (origin: string | undefined): string | null => {
	const u = ingestUrl(origin);
	return u.ok ? u.url.origin : null;
};

/**
 * The address something kept on this computer may go to: the one recorded
 * with it, or, from an older helper that recorded none, the one `connect`
 * saved, or MW_INGEST_ORIGIN when nothing was saved.
 */
export function boundFor(d: From, recorded?: string): string | null {
	return (
		recorded ??
		bare(readConfig(d.home).ingest_origin) ??
		bare(d.env.MW_INGEST_ORIGIN)
	);
}

/**
 * Why the saved key may not be used now: MW_INGEST_ORIGIN names another
 * address than the saved one. Null when they agree, or either is not set.
 */
export function savedElsewhere(d: From): string | null {
	const here = bare(d.env.MW_INGEST_ORIGIN);
	const saved = bare(readConfig(d.home).ingest_origin);
	if (!here || !saved || here === saved) return null;
	return `MW_INGEST_ORIGIN names another address than the one this computer is connected to (${here}, not ${saved}), so the saved key is not used there. To send there, give both a key id and a label: --key-id and --label, or MW_KEY_ID and MW_KEY_LABEL.`;
}

/** The same, unless a key id and a label were both given for this command. */
export function keyProblemElsewhere(
	d: From,
	v: (option: string) => string | undefined,
): string | null {
	const keyId = v("key-id") || d.env.MW_KEY_ID;
	const label = v("label") || d.env.MW_KEY_LABEL;
	return keyId && label ? null : savedElsewhere(d);
}

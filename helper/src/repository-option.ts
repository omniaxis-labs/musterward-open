import { existsSync } from "node:fs";
import { normaliseRepository } from "./intake/repository.ts";

/**
 * A repository a person typed: any remote address, or plainly
 * host/owner/name. The plain form is taken only here. From git, such text
 * would be a folder, so the normaliser itself goes on refusing it, and so
 * is text that names a folder here.
 */
const PLAIN = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+(\/[a-z0-9._~-]+){2,8}\/?$/i;

export function repositoryOption(given: string): string | null {
	const plain = given.trim();
	return normaliseRepository(
		PLAIN.test(plain) && !existsSync(plain) ? `https://${plain}` : given,
	);
}

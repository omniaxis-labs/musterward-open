import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Everything this client keeps lives under ~/.musterward. */
export function musterwardDir(home: string): string {
	return join(home, ".musterward");
}

/**
 * Makes ~/.musterward and the given subdirectories, each mode 0700 even when
 * it already existed with looser rights. Returns the innermost path.
 */
export function privateDir(home: string, ...parts: string[]): string {
	let p = musterwardDir(home);
	for (const part of ["", ...parts]) {
		if (part) p = join(p, part);
		mkdirSync(p, { recursive: true, mode: 0o700 });
		chmodSync(p, 0o700);
	}
	return p;
}

/**
 * Keeps a copy of a file in ~/.musterward/backups before it is changed. An
 * earlier copy is never written over: two in the same millisecond get names
 * of their own.
 */
export function backup(
	d: { home: string; now: () => number },
	path: string,
): void {
	if (!existsSync(path)) return;
	const dir = privateDir(d.home, "backups");
	const stamp = new Date(d.now()).toISOString().replace(/:|\./g, "-");
	const name = `${path.replace(/^\/+/, "").replace(/[/\\]/g, "_")}.${stamp}`;
	for (let n = 1; ; n++) {
		const to = join(dir, n === 1 ? name : `${name}-${n}`);
		try {
			copyFileSync(path, to, constants.COPYFILE_EXCL);
			return;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		}
	}
}

/**
 * Writes a file at mode 0600 in one step: the bytes go to a temporary file
 * in the same directory, are flushed, and are then renamed into place, so a
 * reader never sees a half-written file. With `exclusive`, an existing file
 * is left alone and the call returns false.
 */
export function writeFileAtomic(
	path: string,
	content: string,
	opts: { exclusive?: boolean } = {},
): boolean {
	const tmp = join(
		dirname(path),
		`.${randomBytes(6).toString("hex")}.${process.pid}.tmp`,
	);
	const fd = openSync(tmp, "wx", 0o600);
	try {
		writeSync(fd, content);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	chmodSync(tmp, 0o600);
	try {
		if (opts.exclusive) {
			try {
				linkSync(tmp, path);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
				throw e;
			}
		} else {
			renameSync(tmp, path);
		}
		return true;
	} finally {
		rmSync(tmp, { force: true });
	}
}

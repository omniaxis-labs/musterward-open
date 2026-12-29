/**
 * The only place this client starts a process, for example the macOS
 * `security` tool for the Keychain (keys.ts) or `git rev-parse` for the
 * default workstream (config.ts). The process module is loaded by a dynamic
 * import, only when one of those paths runs.
 *
 * No shell. Output is captured, capped and never shown. A process that runs
 * past its time limit is killed, and the caller gets a plain failure code.
 */

export type ProcessResult = { code: number; stdout: string };

export type ProcessRunner = (
	bin: string,
	args: string[],
	opts: {
		stdin?: string;
		timeoutMs: number;
		cwd?: string;
		/** The most standard output kept (64 KiB unless said). */
		maxStdout?: number;
	},
) => Promise<ProcessResult>;

/** Returned when the process was killed for running too long. */
export const TIMED_OUT = 124;
/** Returned when the process could not be started. */
export const NOT_STARTED = 127;
const MAX_STDOUT = 64 * 1024;

export const runProcess: ProcessRunner = async (bin, args, opts) => {
	const { spawn } = await import("node:child_process");
	return await new Promise<ProcessResult>((resolve) => {
		let done = false;
		const finish = (r: ProcessResult) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(r);
		};
		const child = spawn(bin, args, {
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			...(opts.cwd ? { cwd: opts.cwd } : {}),
		});
		let timedOut = false;
		const timer = setTimeout(() => {
			// Killed, then waited for, so no process outlives the call. A child
			// that is somehow not reaped within a second is given up on.
			timedOut = true;
			child.kill("SIGKILL");
			setTimeout(() => finish({ code: TIMED_OUT, stdout: "" }), 1_000).unref();
		}, opts.timeoutMs);
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (c: string) => {
			if (stdout.length < (opts.maxStdout ?? MAX_STDOUT)) stdout += c;
		});
		child.stderr.resume();
		child.on("error", () => finish({ code: NOT_STARTED, stdout: "" }));
		child.on("close", (code) =>
			finish(
				timedOut
					? { code: TIMED_OUT, stdout: "" }
					: { code: code ?? 1, stdout },
			),
		);
		child.stdin.on("error", () => undefined);
		child.stdin.end(opts.stdin ?? "");
	});
};

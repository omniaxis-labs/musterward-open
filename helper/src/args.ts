/** The options of one command, read without ever echoing a value. */

/** An option name is echoed only when it is plainly a name, never a value. */
function safeName(name: string): string {
	return /^[a-z][a-z-]{0,30}$/.test(name) ? `--${name}` : "(not shown)";
}

export type Parsed = {
	values: Map<string, string>;
	flags: Set<string>;
};

export function parseArgs(
	argv: string[],
	valueNames: readonly string[],
	flagNames: readonly string[],
): Parsed | string {
	const values = new Map<string, string>();
	const flags = new Set<string>();
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (!arg.startsWith("--"))
			return `Unexpected argument in position ${i + 1}`;
		const eq = arg.indexOf("=");
		const name = arg.slice(2, eq === -1 ? undefined : eq);
		if (flagNames.includes(name) && eq === -1) {
			flags.add(name);
			continue;
		}
		if (!valueNames.includes(name)) return `Unknown option ${safeName(name)}`;
		if (values.has(name)) return `--${name} is given twice`;
		const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
		if (value === undefined) return `--${name} needs a value`;
		values.set(name, value);
	}
	return { values, flags };
}

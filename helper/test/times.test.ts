import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { localTime, timeZoneOf } from "../src/times.ts";

const AT = "2026-12-20T03:10:00Z";
const NOW = Date.parse("2026-12-20T03:20:00Z");
const TIMES = fileURLToPath(new URL("../src/times.ts", import.meta.url));

/** The time as a helper started with this TZ shows it. */
function shownWith(TZ: string): string {
	return execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`const { localTime, timeZoneOf } = await import(${JSON.stringify(TIMES)});
			process.stdout.write(localTime("${AT}", ${NOW}, timeZoneOf({})));`,
		],
		{ env: { ...process.env, TZ }, encoding: "utf8" },
	);
}

describe("the time zone times are shown in", () => {
	it("is the computer's own", () => {
		expect(shownWith("Australia/Sydney")).toBe("14:10 Sydney time");
	});

	// Node has no name for these zones, or one it cannot format with.
	it.each([":/etc/localtime", "UTC0", ""])(
		"still shows a time with TZ=%j",
		(tz) => {
			expect(shownWith(tz)).toMatch(
				/^([A-Z][a-z]{2} .*)?\d{2}:\d{2} \S.* time$/,
			);
		},
	);

	it("is UTC when the zone cannot be used", () => {
		expect(timeZoneOf({ timeZone: "Etc/Nowhere" })).toBe("UTC");
		expect(localTime(AT, NOW, timeZoneOf({ timeZone: "" }))).toBe(
			"03:10 UTC time",
		);
	});
});

/** Times as people read them: 24-hour, in a named time zone. */

/**
 * The zone to show times in: the computer's own unless given. Some values of
 * TZ leave Node with no name for the zone, or one it refuses to format with:
 * times are then in UTC, because a question or an answer must never be lost
 * over how its time is shown.
 */
export function timeZoneOf(d: { timeZone?: string }): string {
	try {
		const zone = d.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
		if (!zone) return "UTC";
		new Intl.DateTimeFormat("en-AU", { timeZone: zone });
		return zone;
	} catch {
		return "UTC";
	}
}

/** A zone in words: "Australia/Sydney" is "Sydney time", "UTC" is "UTC time". */
function zoneWords(timeZone: string): string {
	return `${timeZone.slice(timeZone.lastIndexOf("/") + 1).replace(/_/g, " ")} time`;
}

/**
 * A time and its zone: "18:10 Sydney time" today, "Thu 5 Nov 18:10 Sydney
 * time" on another day.
 */
export function localTime(
	iso: string,
	nowMs: number,
	timeZone: string,
): string {
	const t = Date.parse(iso);
	if (!Number.isFinite(t)) return "an unknown time";
	const hm = new Intl.DateTimeFormat("en-AU", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(t);
	const day = (ms: number) =>
		new Intl.DateTimeFormat("en-CA", { timeZone }).format(ms);
	const words = `${hm} ${zoneWords(timeZone)}`;
	if (day(t) === day(nowMs)) return words;
	const date = new Intl.DateTimeFormat("en-AU", {
		timeZone,
		weekday: "short",
		day: "numeric",
		month: "short",
	})
		.format(t)
		.replace(",", "");
	return `${date} ${words}`;
}

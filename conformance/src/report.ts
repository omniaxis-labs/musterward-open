import type { Level } from "./cases.ts";

/** "unjudged" is neither: a busy receiver, or a sender that sent nothing. */
export type Outcome = "pass" | "fail" | "unjudged";

export type Result = {
	id: string;
	level: Level;
	/** The section of protocol/README.md it comes from. */
	from: string;
	outcome: Outcome;
	got: string;
};

/**
 * Conforms when every MUST passed. One that failed settles it; otherwise one
 * that could not be judged leaves it open.
 */
export function verdict(results: readonly Result[]): Outcome {
	const musts = results.filter((r) => r.level === "must");
	if (musts.some((r) => r.outcome === "fail")) return "fail";
	return musts.length > 0 && musts.every((r) => r.outcome === "pass")
		? "pass"
		: "unjudged";
}

export const EXIT: Record<Outcome, number> = { pass: 0, fail: 1, unjudged: 3 };

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function asText(side: string, results: readonly Result[]): string {
	const lines = results.map((r) => {
		if (r.outcome === "pass") return `pass  ${r.id}`;
		const mark =
			r.outcome === "unjudged" ? "????" : r.level === "must" ? "FAIL" : "warn";
		return `${mark}  ${r.id}: ${r.got} (section ${r.from})`;
	});
	const of = (level: Level, outcome: Outcome) =>
		results.filter((r) => r.level === level && r.outcome === outcome).length;
	const all = count(results.length, "check");
	const words: Record<Outcome, string> = {
		pass: `This ${side} conforms to protocol v1: ${all}, ${count(of("should", "fail"), "warning")}.`,
		fail: `This ${side} does not conform to protocol v1: ${of("must", "fail")} of ${all} failed.`,
		unjudged: `This ${side} could not be judged: ${of("must", "unjudged")} of ${all} got no answer to judge.`,
	};
	return [...lines, "", words[verdict(results)]].join("\n");
}

export const asJson = (side: string, results: readonly Result[]): string =>
	JSON.stringify(
		{ kit: 1, protocol: 1, side, verdict: verdict(results), results },
		null,
		2,
	);

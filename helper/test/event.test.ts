import { describe, expect, it } from "vitest";
import { checkEvent, findSecretField, parseCodex } from "../src/event.ts";
import { at, base, invalid, now, secretEvents, valid } from "./samples.ts";

describe("checkEvent", () => {
	it("accepts every event the helper sends", () => {
		for (const e of valid)
			expect(checkEvent(e, now).ok, JSON.stringify(e)).toBe(true);
	});

	it("returns the event cleaned", () => {
		const r = checkEvent(
			base({
				data: { stage: "design", status: "done", title: "  ﬁ\u200b x  " },
			}),
			now,
		);
		expect(r.ok && r.event.data).toEqual({
			stage: "design",
			status: "done",
			title: "fi x",
		});
	});

	it("refuses every event a receiver refuses", () => {
		for (const e of invalid)
			expect(checkEvent(e, now).ok, JSON.stringify(e)).toBe(false);
	});

	it("names the field in each problem, never the value", () => {
		const r = checkEvent(
			base({ data: { stage: "testing", status: "done", title: "q" } }),
			now,
		);
		expect(r).toEqual({
			ok: false,
			problems: [expect.stringMatching(/^title/)],
		});
		const s = checkEvent(base({ workstream: "Sekrit Name" }), now);
		expect(JSON.stringify(s)).not.toContain("Sekrit");
	});

	it("gives a canonical body: field order is fixed", () => {
		const shuffled = {
			data: { status: "on_track", stage: "development" },
			source: { session: "", tool: "cli" },
			workstream: "w",
			kind: "workstream.update",
			occurred_at: at(now),
			event_id: "01900000-0000-7000-8000-000000000001",
		};
		const r = checkEvent(shuffled, now);
		expect(r.ok).toBe(true);
		if (r.ok)
			expect(Object.keys(r.event)).toEqual([
				"event_id",
				"occurred_at",
				"kind",
				"workstream",
				"source",
				"data",
			]);
	});
});

describe("findSecretField", () => {
	it("names the field that holds a secret, not the value", () => {
		expect(secretEvents.length).toBe(14);
		for (const { field, event } of secretEvents) {
			const r = checkEvent(event, now);
			expect(r.ok, field).toBe(true);
			if (!r.ok) continue;
			const hit = findSecretField(r.event);
			expect(hit?.field).toBe(field);
			expect(JSON.stringify(hit)).not.toContain("ghp_");
			expect(JSON.stringify(hit)).not.toContain("AKIA");
		}
	});

	it("passes clean text", () => {
		const r = checkEvent(
			base({ data: { stage: "testing", status: "done", note: "All green." } }),
			now,
		);
		expect(r.ok && findSecretField(r.event)).toBeNull();
	});
});

describe("parseCodex", () => {
	it("keeps only type and thread-id", () => {
		expect(
			parseCodex(
				JSON.stringify({
					type: "agent-turn-complete",
					"thread-id": "t-1",
					"input-messages": ["x"],
				}),
			),
		).toEqual({ ok: true, type: "agent-turn-complete", threadId: "t-1" });
		expect(parseCodex('{"type":"agent-turn-complete"}')).toEqual({
			ok: true,
			type: "agent-turn-complete",
			threadId: "",
		});
	});

	it("refuses anything else", () => {
		for (const bad of [
			"",
			"nope",
			"[]",
			"null",
			'{"thread-id":"t"}',
			'{"type":""}',
			'{"type":"Agent Turn"}',
			'{"type":"agent-turn-complete","thread-id":7}',
		]) {
			expect(parseCodex(bad).ok, bad).toBe(false);
		}
	});
});

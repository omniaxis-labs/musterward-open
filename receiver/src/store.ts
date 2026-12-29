import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { Event } from "./schema.ts";

/**
 * An append-only JSON Lines file: one accepted event per line, with the key
 * that signed it and the SHA-256 of the exact body. Event ids are unique:
 * the same id with the same body again is a harmless retry; the same id
 * with a different body is a conflict and is not stored.
 */

export type Stored = {
	received_at: string;
	key_id: string;
	body_sha256: string;
	event: Event;
};

export type Outcome = "stored" | "duplicate" | "conflict";

export interface EventStore {
	put(keyId: string, body: Buffer, event: Event, nowMs: number): Outcome;
	all(): readonly Stored[];
}

export function sha256(body: Buffer): string {
	return createHash("sha256").update(body).digest("hex");
}

/** Keeps everything in memory; for tests and trying the receiver out. */
export class MemoryStore implements EventStore {
	protected readonly rows: Stored[] = [];
	protected readonly byId = new Map<string, string>();

	put(keyId: string, body: Buffer, event: Event, nowMs: number): Outcome {
		const hash = sha256(body);
		const known = this.byId.get(event.event_id);
		if (known !== undefined) return known === hash ? "duplicate" : "conflict";
		const row: Stored = {
			received_at: new Date(nowMs).toISOString(),
			key_id: keyId,
			body_sha256: hash,
			event,
		};
		this.write(row);
		this.rows.push(row);
		this.byId.set(event.event_id, hash);
		return "stored";
	}

	all(): readonly Stored[] {
		return this.rows;
	}

	protected write(_row: Stored): void {}
}

/** The same, kept in a file that survives restarts. */
export class JsonlStore extends MemoryStore {
	private readonly file: string;
	/** The file's last line was cut short, so the next one starts on its own. */
	private torn = false;

	constructor(file: string) {
		super();
		this.file = file;
		if (!existsSync(file)) return;
		const text = readFileSync(file, "utf8");
		this.torn = text !== "" && !text.endsWith("\n");
		for (const line of text.split("\n")) {
			if (line.trim() === "") continue;
			try {
				const row = JSON.parse(line) as Stored;
				this.rows.push(row);
				this.byId.set(row.event.event_id, row.body_sha256);
			} catch {
				// A torn last line from a crash is skipped, never repaired.
			}
		}
	}

	protected override write(row: Stored): void {
		const start = this.torn ? "\n" : "";
		appendFileSync(this.file, `${start}${JSON.stringify(row)}\n`, {
			mode: 0o600,
		});
		this.torn = false;
	}
}

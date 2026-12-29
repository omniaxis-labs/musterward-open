import type { KeyObject } from "node:crypto";
import type { Activity, ActivityEntry } from "./activity.ts";
import { signRequest, uuidv7 } from "./sign.ts";

/**
 * POST /v1/device: the helper's signed report about itself (version, tools,
 * projects, hooks, background service, sync progress) and the activity
 * entries waiting in the outbox, at most 100 a request. Signed exactly as
 * an event, sent only to the configured ingest origin, never following a
 * redirect. A 410 means Musterward disconnected this computer: the caller
 * removes the hooks and the background service.
 */

export const DEVICE_PATH = "/v1/device";
const BATCH = 100;
const MAX_BATCHES = 20;
const TIMEOUT_MS = 10_000;

export type DeviceReport = {
	helper_version?: string;
	os?: string;
	tools?: string[];
	projects?: Array<{ name: string; repository: string | null }>;
	hooks?: Record<string, boolean>;
	/** Tools whose hooks are an earlier helper's, heartbeats only. */
	hooks_outdated?: Record<string, boolean>;
	service?: boolean;
	sync?: {
		state: "idle" | "syncing" | "done" | "failed";
		sent?: number;
		total?: number;
		started_at?: string;
		finished_at?: string;
		message?: string;
	};
	/**
	 * The work file kept in sync: its name and its folder's
	 * name, never a path; null when none is chosen.
	 */
	work_file?: { name: string; folder: string; syncing: boolean } | null;
};

export type DeviceDeps = {
	now: () => number;
	fetch: typeof globalThis.fetch;
	timeout: (ms: number) => AbortSignal;
	activity: Activity;
};

export type DeviceResult = "ok" | "disconnected" | "failed";

/** A step the portal asked this computer to take. */
export type PortalRequest = {
	id: string;
	kind:
		| "hooks_install"
		| "history_import"
		| "service_install"
		| "board_sync_stop";
	params: Record<string, unknown>;
};

export type RequestUpdate = {
	id: string;
	state: "asked" | "running" | "done" | "declined" | "failed";
	message?: string;
};

export type DeviceAnswer = {
	result: DeviceResult;
	/** When the key that signed stops working. */
	keyExpiresAt: Date | null;
	requests: PortalRequest[];
	/**
	 * Musterward's answer to a renewal: renewed (the new key's id and expiry),
	 * or why not.
	 */
	renewal:
		| { outcome: "renewed"; keyId: string; expiresAt: Date }
		| {
				outcome:
					| "not_yet"
					| "not_live"
					| "already_renewed"
					| "copied"
					| "rotated";
		  }
		| null;
};

const forUpload = (e: ActivityEntry) => ({
	id: e.id,
	at: e.at,
	kind: e.kind,
	summary: e.summary,
	detail: e.detail,
});

async function postOnce(
	d: DeviceDeps,
	input: { origin: URL; keyId: string; privateKey: KeyObject; body: string },
): Promise<{ status: number | null; json: Record<string, unknown> | null }> {
	const url = new URL(DEVICE_PATH, input.origin.origin);
	const req = signRequest({
		url,
		keyId: input.keyId,
		privateKey: input.privateKey,
		eventId: uuidv7(d.now()),
		body: input.body,
		nowMs: d.now(),
	});
	try {
		const res = await d.fetch(req.url, {
			method: "POST",
			headers: req.headers,
			body: req.body,
			redirect: "manual",
			signal: d.timeout(TIMEOUT_MS),
		});
		let json: Record<string, unknown> | null = null;
		try {
			json = (await res.json()) as Record<string, unknown>;
		} catch {
			json = null;
		}
		return { status: res.status, json };
	} catch {
		return { status: null, json: null };
	}
}

const KINDS = [
	"hooks_install",
	"history_import",
	"service_install",
	"board_sync_stop",
];

function requestsOf(json: Record<string, unknown> | null): PortalRequest[] {
	const list = json?.requests;
	if (!Array.isArray(list)) return [];
	return list
		.filter(
			(q): q is Record<string, unknown> =>
				typeof q === "object" &&
				q !== null &&
				typeof (q as Record<string, unknown>).id === "string" &&
				KINDS.includes(String((q as Record<string, unknown>).kind)),
		)
		.map((q) => ({
			id: String(q.id),
			kind: q.kind as PortalRequest["kind"],
			params:
				typeof q.params === "object" && q.params !== null
					? (q.params as Record<string, unknown>)
					: {},
		}));
}

/**
 * Sends the report (when given), any updates on the portal's requests and a
 * renewal (when asked), then the outbox, batch by batch; returns what
 * Musterward answered. The upload is recorded in the local log only, so it
 * never feeds itself.
 */
export async function reportDevice(
	d: DeviceDeps,
	input: {
		origin: URL;
		keyId: string;
		privateKey: KeyObject;
		report?: DeviceReport;
		updates?: RequestUpdate[];
		renewPublicKey?: string;
	},
): Promise<DeviceAnswer> {
	let report = input.report;
	let extra: Record<string, unknown> = {
		...(input.updates && input.updates.length > 0
			? { request_updates: input.updates }
			: {}),
		...(input.renewPublicKey
			? { renew: { public_key: input.renewPublicKey } }
			: {}),
	};
	const answer: DeviceAnswer = {
		result: "ok",
		keyExpiresAt: null,
		requests: [],
		renewal: null,
	};
	for (let i = 0; i < MAX_BATCHES; i++) {
		const batch = d.activity.pending(BATCH);
		const body = JSON.stringify({
			...(report ? { report } : {}),
			...extra,
			...(batch.length > 0 ? { activity: batch.map(forUpload) } : {}),
		});
		const { status, json } = await postOnce(d, { ...input, body });
		d.activity.record(
			status === 200 ? "request" : "error",
			status === 200
				? report
					? "Told Musterward how this computer is set up"
					: `Sent ${batch.length} activity entries to Musterward`
				: status === 410
					? "Musterward says this computer was disconnected"
					: `Could not send this computer's report (${status ?? "not reached"})`,
			{
				method: "POST",
				path: DEVICE_PATH,
				...(status === null ? {} : { status }),
				bytes: Buffer.byteLength(body),
				key_id: input.keyId,
				signature: "signed",
				...(report || Object.keys(extra).length > 0
					? { body: { ...(report ? { report } : {}), ...extra } }
					: {}),
				entries: batch.length,
			},
			{ local: true },
		);
		if (status === 410) return { ...answer, result: "disconnected" };
		if (status !== 200) return { ...answer, result: "failed" };
		d.activity.sent(new Set(batch.map((e) => e.id)));
		if (i === 0) {
			const exp = Date.parse(String(json?.key_expires_at ?? ""));
			answer.keyExpiresAt = Number.isFinite(exp) ? new Date(exp) : null;
			answer.requests = requestsOf(json);
			const r = json?.renewal as Record<string, unknown> | undefined;
			if (
				r?.outcome === "renewed" &&
				typeof r.key_id === "string" &&
				/^[A-Za-z0-9_-]{1,100}$/.test(r.key_id)
			)
				answer.renewal = {
					outcome: "renewed",
					keyId: r.key_id,
					expiresAt: new Date(Date.parse(String(r.expires_at))),
				};
			else if (
				r?.outcome === "not_yet" ||
				r?.outcome === "not_live" ||
				r?.outcome === "already_renewed" ||
				r?.outcome === "copied" ||
				r?.outcome === "rotated"
			)
				answer.renewal = { outcome: r.outcome };
		}
		report = undefined;
		extra = {};
		if (batch.length < BATCH) break;
	}
	return answer;
}

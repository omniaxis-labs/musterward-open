# Musterward event protocol, version 1

**Status:** draft for review. This document describes the wire format that senders use today; version 1 accepts it unchanged.

A sender (usually the `mw-push` helper on a developer's computer) reports what a coding agent is doing as small JSON events, each signed with that computer's Ed25519 key. A receiver checks the signature and the schema and stores the event. The [reference receiver](../receiver/README.md) is one receiver; anything that follows this document is another.

The key words MUST, MUST NOT, SHOULD and MAY are used as described in RFC 2119.

## 1. Transport

A sender delivers one event per request:

```
POST /v1/events
Content-Type: application/json
Musterward-Key: <key id>
Musterward-Timestamp: <unix seconds>
Musterward-Event-Id: <the event's event_id>
Musterward-Signature: v1a=<signature, base64url>

<body: one event, UTF-8 JSON, at most 16 KB>
```

- The signature is Ed25519 over the bytes of `<event id>.<timestamp>.<body>`, using the exact body bytes sent.
- Keys and signatures are base64url with no padding: 32 bytes for a public key, 64 bytes for a signature. Each has exactly one spelling, with the unused bits of its last character zero. A receiver MUST refuse any other.
- A receiver MUST answer 401 when it does not know the key, when the timestamp is more than 300 seconds from its own clock, and when the signature is missing, misspelt or wrong.
- A receiver MUST refuse a request whose header event id differs from the body's `event_id` (it MAY answer 401 when the header's is not a lowercase UUIDv7), a body over 16 KB (16,384 bytes), a body that is not JSON, and any content type but `application/json`. It MUST take a body of up to 16 KB.
- Senders SHOULD sign at the moment of sending, so a queued event is always fresh.

### Replay

The signature covers the event id, the timestamp and the body, but not the receiver's address. Within one receiver, a replayed request is harmless: the event id is already stored, so the answer is 202 and nothing changes. Across receivers it is not: for up to 300 seconds after it was signed, anyone who captures a request can deliver it to another receiver that trusts the same key. So:

- Use a separate key for each receiver; never list one computer's key on two receivers.
- Send only over TLS (plain HTTP only to the same computer).
- A receiver MUST keep event ids for at least the 300-second window, even if it keeps nothing else.

### Answers

| Status | Meaning | Sender should |
|---|---|---|
| 202 | stored, or a repeat of an event already stored | drop it from its queue |
| 400, 413, 415, 422 | the event is wrong and will never be accepted | drop it and record why |
| 401 | the key, the timestamp or the signature was refused | stop and ask the person to check the key |
| 404 | the question or request the event names is not one the receiver holds (section 3) | drop it and record why |
| 409 | that event id was stored with a different body; a receiver MAY answer 422 instead | drop it and record why |
| 429, 503 | try later (honor `Retry-After`) | keep it queued |

A receiver that answers 429 or 503 SHOULD send `Retry-After`. It MUST NOT use them for an event it will never accept.

## 2. Envelope

Every event is a closed JSON object. A receiver MUST refuse an event with an unknown field at any level, without a field this document does not call optional, or with a value that breaks a rule below.

| Field | Type | Rule |
|---|---|---|
| `event_id` | string | a lowercase UUIDv7, unique per event |
| `occurred_at` | string | a real UTC date and time, `YYYY-MM-DDTHH:MM:SS`, then optionally a point and a fraction of a second, then `Z`; hours 00 to 23; from 2000 to five minutes ahead of the receiver's clock |
| `workstream` | string | slug: lowercase letters, digits and hyphens, 1 to 63 characters, starting with a letter or digit |
| `source` | object | `tool`: `claude-code`, `codex`, `grok-build`, `antigravity`, `cli`, or `gate` for a script that checks and lands changes; `session`: text, at most 120 characters |
| `repository` | string, optional | a normalized remote: the host, then one to eight path parts, joined by `/`. Lowercase letters, digits, `.` and `-`, and in the path also `_` and `~`. The host starts with a letter or digit and has at most 253 characters; each path part has 1 to 100. No scheme, user or port; at most 300 characters in all. The sender also takes `.git` off the end |
| `kind` | string | one of the kinds in section 3 |
| `data` | object | the kind's fields |

Text is cleaned before its length is counted:

1. Remove every character in Unicode's general categories Cc (except the line feed) and Cf, every one with the property Default_Ignorable_Code_Point, and the blank braille pattern U+2800.
2. Normalize to NFKC, then remove the same characters again.
3. Take white space off both ends.

A length is the number of Unicode code points, so an emoji of one code point counts as one character.

## 3. Kinds

| Kind | `data` |
|---|---|
| `workstream.update` | `stage` (`planning`, `design`, `development`, `testing`, `delivered`), `status` (`on_track`, `waiting_owner`, `blocked`, `done`, `not_started`, `paused`), and optionally `title`, `programme`, `next`, `owner_action`, `note`, `branch`, `pr`, `migrations`, `doc` |
| `session.heartbeat` | empty object |
| `session.status` | `moment` (`start`, `turn`, `end`), optionally `title`, `branch` |
| `agent.question` | `prompt`, `problem`, optionally `impact`, `positive`, `negative`, `urgency`, `wait_minutes`; `options`: two to four of `{ key, label, description, recommended }`, keyed `a` to `d` in order, exactly one recommended; optionally `safe_option` |
| `agent.question_withdrawn` | `question_id` (UUID), `reason` (`answered_at_computer`, `no_longer_needed`) |
| `agent.question_context` | `request_id` (UUID), `context` |

| Field | Rule |
|---|---|
| `title`, `programme` | text, 2 to 120 characters |
| `next`, `owner_action`, `doc` | text, at most 300 |
| `note` | text, at most 600 |
| `branch` | text, at most 200 |
| `pr` | a whole number, 1 to 9,007,199,254,740,991 |
| `migrations` | at most 50 strings of 14 digits |
| `prompt` | text, 2 to 300 |
| `problem` | text, 1 to 600 |
| `impact` | text, at most 600 |
| `positive`, `negative` | text, at most 400 |
| `label`, `description` of an option | text, 1 to 80, and at most 200 |
| `recommended` | true or false |
| `safe_option` | the key of one of the options, or null |
| `urgency` | `normal` or `blocking` |
| `wait_minutes` | a whole number, 5 to 4320 |
| `question_id`, `request_id` | a UUID of version 1 to 8, or the nil UUID; a sender writes it in lowercase |
| `context` | text, 1 to 1500 |

- A sender SHOULD give a `title` with the first event for a workstream. A receiver MAY refuse one without it (422).
- A receiver that keeps questions MAY give each one an id of its own, as `question_id` in its answer to `agent.question`; a withdrawal names that id. It MAY answer 404 to a withdrawal or context for a question or request it does not hold.

Receivers MAY define further kinds of their own; a receiver MUST refuse a kind it does not know.

## 4. Secrets

Senders MUST remove credential-shaped values before signing. Receivers SHOULD refuse an event that still contains one, and MUST NOT repeat the value anywhere in their answer, its headers included.

## 5. CloudEvents mapping

A version 1 event maps one to one onto a [CloudEvents 1.0](https://cloudevents.io) event, so receivers can forward it to tools that speak CloudEvents.

| CloudEvents attribute | From |
|---|---|
| `specversion` | `1.0` |
| `id` | `event_id` |
| `source` | `mw-push://<repository>` when present, else `mw-push://unknown` |
| `type` | `dev.musterward.` followed by `kind`, for example `dev.musterward.workstream.update` |
| `subject` | `workstream` |
| `time` | `occurred_at` |
| `datacontenttype` | `application/json` |
| `data` | `data` |
| `mwtool`, `mwsession` (extensions) | `source.tool`, `source.session` |
| `mwkeyid`, `mwsignature` (extensions) | the `Musterward-Key` and `Musterward-Signature` headers |

The signature covers the version 1 body, not the CloudEvents form: to verify a forwarded event, rebuild the original body.

## 6. OpenTelemetry field names

Where a field means the same as an OpenTelemetry semantic convention, exporters SHOULD use the OpenTelemetry name. These conventions for AI agents are still drafts and may change.

| Protocol field | OpenTelemetry attribute |
|---|---|
| `source.tool` | `gen_ai.agent.name` |
| `source.session` | `gen_ai.conversation.id` |
| `repository` | `vcs.repository.url.full` (rebuilt as a URL) |
| `data.branch` | `vcs.ref.head.name` |
| `data.pr` | `vcs.change.id` |

## 7. Conformance

A sender or receiver conforms when it passes the [conformance kit](../conformance/README.md) for its side.

## 8. License

This document is under the [Apache License 2.0](LICENSE), unlike the code in this repository, the conformance kit included. Anyone may write a sender or a receiver from it.

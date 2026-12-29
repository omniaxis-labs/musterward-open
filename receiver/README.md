# Reference receiver

**Reference, single team, hobby use.** A small server that accepts signed events on [protocol v1](../protocol/README.md) from the computers you list, keeps them in a file, and shows the latest state of each workstream.

It is written from the protocol alone and shares no code with any hosted service. It has no accounts, no roles, no routing of questions to people, no history beyond its own file and no background jobs. Its limits are its own and are listed below.

## Run it

You need Node.js 24 or later. Nothing else is installed: the receiver uses only Node's own modules.

```bash
cd receiver
# keys.json lists the computers allowed to send, by key id
echo '{ "my-laptop": "<raw Ed25519 public key, base64url>" }' > keys.json
RECEIVER_KEYS_FILE=keys.json node src/main.ts
```

Open <http://127.0.0.1:8080>.

| Variable | Meaning | Default |
|---|---|---|
| `RECEIVER_KEYS_FILE` | JSON file of key ids and raw Ed25519 public keys (base64url, 32 bytes) | required |
| `RECEIVER_DATA_FILE` | Where events are kept, one JSON object per line | `events.jsonl` |
| `RECEIVER_HOST` | Address to listen on | `127.0.0.1` (this computer only) |
| `RECEIVER_PORT` | Port | `8080` |
| `RECEIVER_PUBLIC_HOST` | Host names it is reached by behind your proxy, comma separated | none |
| `RECEIVER_TRUST_PROXY` | `on` when a proxy on this computer forwards the requests: the address limit then counts the client named last in `X-Forwarded-For` | off |

The receiver speaks plain HTTP. Put it behind a TLS proxy before anything outside your computer can reach it.

It answers only to the host names `localhost`, `127.0.0.1` and `[::1]`, plus those in `RECEIVER_PUBLIC_HOST`; any other `Host` header gets 421. This stops a web page you visit from reading your board through DNS rebinding. Anyone who can reach an allowed name can read the board, so do not expose it beyond the people who should see it.

## What it checks

`POST /v1/events` answers in this order and stops at the first refusal:

| Answer | When |
|---|---|
| 429 | this address sent more than 120 requests this minute (failed ones count). Requests from this computer are not counted, so a local proxy's address is never shut out; with `RECEIVER_TRUST_PROXY=on`, each client behind the proxy is counted instead |
| 413 | the body is over 16 KB |
| 415 | the body is not `application/json` |
| 401 | the key is missing or unknown, the signature does not verify, or the timestamp is more than five minutes from the receiver's clock |
| 429 | the key has sent more than 600 signed events this hour (refused ones count) |
| 400 | the body is not JSON |
| 422 | the body breaks the closed schema, its `event_id` differs from the `Musterward-Event-Id` header, or a value looks like a credential |
| 409 | the same event id was already stored with a different body |
| 202 | stored, or the same event sent again (a retry) |

Error bodies carry a fixed reason and never repeat a value that was sent. A 422 also names the field at fault, and so the name of a field it does not know.

## Limits

- One team, one file. There is no way to separate people or organizations.
- Keys are listed by hand; there is no pairing and no revocation beyond editing `keys.json` and restarting.
- Questions are shown, not routed: nobody is notified and no answer goes back to the agent.
- The limits are kept in memory and reset on restart.
- The board refreshes every 15 seconds and shows times in UTC.

## Tests

```bash
node --test "test/**/*.test.ts"
```

## License

The [PolyForm Shield License 1.0.0](LICENSE): free for yourself and inside your organization, but not for a product that competes with ours. The [main README](../README.md#license) says more.

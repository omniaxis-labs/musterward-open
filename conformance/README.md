# Conformance kit

Tests whether a receiver or a sender keeps to [event protocol version 1](../protocol/README.md). It needs Node.js 24 or later and nothing else.

Each check comes from a sentence in the protocol. Only the status of an answer is judged, and that a credential is not repeated in it; the words in an answer are yours to choose. A failed **MUST** means it does not conform. A failed **SHOULD** is a warning. If you think a check asks for more than the protocol says, that is a fault in the kit: please open an issue.

## Test a receiver

**Use a test receiver, not one people rely on.** The kit stores about 40 made-up events, three of them questions, in workstreams whose names start with `conformance-kit`. It also sends about 150 that should be refused.

```bash
cd conformance

# Makes a key for the kit and prints the public half
node src/main.ts key kit.json
```

List that public key in your receiver under a name, here `kit`. Then:

```bash
node src/main.ts receiver http://127.0.0.1:8080 --key kit.json --key-id kit
```

Plain HTTP is used only for a receiver on the same computer, and redirects are not followed. The clocks of the two computers must agree to within a minute. When the receiver says to try later (429 or 503), the kit waits as long as `Retry-After` says, or a minute if it says nothing: up to two minutes, twice for each check. After five checks in a row that it cannot judge, it stops trying. Keep the key for the kit alone, and take it off the receiver afterwards.

## Test a sender

The kit starts the [reference receiver](../receiver/README.md) on your computer and runs your sender's command twice. Every event posted to `/v1/events` is judged; other requests are answered 404 and left out. A good event is answered 503 the first time, as if the receiver were away, and taken when it comes again, later in the same run or in the second.

```bash
node src/main.ts sender --public-key <your sender's public key> --key-id my-laptop -- \
  my-sender --to {origin} --key-id my-laptop
```

`{origin}` in the command becomes the receiver's address. The same address is in `CONFORMANCE_ORIGIN`. Each run may take two minutes; `--timeout <seconds>` changes that. When a run ends, whatever is left running in the command's process group is stopped, so a sender that works in the background must finish its sending before the command ends. The command's own exit code is not judged.

Give a command that does all your sender does in use: if sending what was kept is a step of its own, run that too. For the `mw-push` helper, with a home folder and a key made for the test:

```bash
export HOME="$(mktemp -d)"   # in a terminal of its own: your real home is left alone
node ../helper/bin/mw-push init --label conformance --store file
node src/main.ts sender --public-key <the key it printed> --key-id kit -- \
  env MW_INGEST_ORIGIN={origin} MW_KEY_ID=kit MW_KEY_LABEL=conformance sh -c '
    node ../helper/bin/mw-push send --workstream conformance-kit --stage testing --status on_track
    node ../helper/bin/mw-push spool --flush'
```

## Results

The kit exits with 0 when it conforms, 1 when it does not, 2 when the command itself is wrong, and 3 when it could not be judged: the receiver stayed busy or gave no answer, or the sender sent nothing or did not finish. `--json` prints every check:

```json
{
  "kit": 1,
  "protocol": 1,
  "side": "receiver",
  "verdict": "pass",
  "results": [
    { "id": "accepts a signed event", "level": "must", "from": "1", "outcome": "pass", "got": "202" }
  ]
}
```

`from` is the section of the protocol. The `id`s stay the same within a version of the kit.

## What it does not test

- How long a receiver keeps event ids, and whether it shows what it stored.
- Its limits on how much it takes: 429 is a fair answer, but not one the kit can judge. One run sends about 195 requests, so the reference receiver, which takes 600 signed events an hour from a key, has room for three runs.
- Whether a sender takes `.git` off a repository, or cleans text and removes credentials before signing, beyond what your command happens to send.
- A withdrawal or context for a question the receiver does hold: 202 and 404 both pass.
- Whether a receiver sends `Retry-After`, or answers 429 for an event it will never take: the second ends as "could not be judged".
- A workstream's first event without a title, which a receiver may refuse: the kit always gives one.
- Whether a sender signs at the moment of sending, or waits before it tries again: two copies sent at once look the same as a quick second try.

## Tests

```bash
npm install
npm test
npm run typecheck
```

## License

The [PolyForm Shield License 1.0.0](LICENSE): free for yourself and inside your organization, but not for a product that competes with ours. The [main README](../README.md#license) says more.

# Contributing

Thank you for wanting to help. This repository holds the `mw-push` helper, the Musterward event protocol and its reference receiver and conformance kit. The most useful contributions today are:

- **Support for another coding tool:** the helper works with Claude Code, Codex, Grok Build (formerly Cursor) and Antigravity. Each further tool is a small, separate piece: see [Adding a coding tool](helper/README.md#adding-a-coding-tool).
- **Protocol feedback:** anything unclear, ambiguous or hard to implement in [protocol/README.md](protocol/README.md).
- **Receiver fixes:** bugs, tests, and small improvements that keep it simple. The receiver is a reference for one team; features for organizations belong in a separate project.
- **Your own sender or receiver:** tell us about it in an issue, so we can link to it.

Security issues are not reported here: please read [SECURITY.md](SECURITY.md).

## Before you start

For anything bigger than a small fix, open an issue first and describe what you want to change and why. That saves you writing code we would not accept.

## Making a change

1. Fork the repository and create a branch.
2. Make your change, with tests. The helper, the receiver and the kit use only Node.js's own modules at run time; please keep it that way.
3. Run the tests (Node.js 24 or later):

   ```bash
   (cd helper && npm install && npm test)
   (cd receiver && npm test)
   (cd conformance && npm test)
   ```

4. Sign off every commit (see below) and open a pull request that says what changed and why.

The same tests run on every pull request, and a maintainer reviews each one. A maintainer starts the tests on each contribution from outside, so they may not run at once.

## Sign your commits, and what that agrees to

Sign off each commit. That says two things:

1. You wrote the change, or may pass it on, as the [Developer Certificate of Origin 1.1](https://developercertificate.org) sets out, read with the license of the file you changed.
2. You keep your copyright, and you give OmniAxis Labs LLC a lasting right, at no charge, to use, change and share your change under the license of that file and under other terms, commercial ones included. We ask for this because we also license Musterward commercially.

```bash
git commit -s -m "Explain the change"
```

The name and address in the sign-off must be your own.

Help from AI tools is welcome. The person who signs off is responsible for the change, as for any other code.

## License

Others receive your contribution under the license of the file you changed: the [PolyForm Shield License 1.0.0](LICENSE) for code, and the [Apache License 2.0](protocol/LICENSE) for the event protocol.

## Conduct

Everyone taking part follows our [Code of Conduct](CODE_OF_CONDUCT.md).

# Security policy

Thank you for helping keep Musterward and the people who use it safe. Please report a vulnerability privately, never in a public issue, pull request or discussion.

## What this policy covers

- The [`mw-push` helper](helper/README.md) and the [reference receiver](receiver/README.md) in this repository.
- The [event protocol](protocol/README.md): a flaw in the design, not only in our code.
- The hosted Musterward service: reports about it come through the same channel. Report what you notice in ordinary use; do not probe, scan or attack the service to look for flaws (see Safe harbour).

## How to report

Use **GitHub private vulnerability reporting**: open the repository's **Security** tab and choose **Report a vulnerability**. The report reaches the maintainers privately, and you can follow it there. Please do not report a vulnerability in a public issue, discussion or pull request.

Please include:

- what is affected (file, version or commit, and the protocol section if it is a design issue);
- how to reproduce it, as small as you can make it;
- what an attacker could do with it;
- whether you have told anyone else, and when you plan to publish.

Do not send real credentials, personal data or other people's events. Test only against a receiver you run yourself.

## What happens next

| Step | When |
|---|---|
| We acknowledge your report | within 3 working days |
| We confirm whether it is a vulnerability, and its severity | within 10 working days |
| We send a fix or a plan with dates | within 30 days |
| Coordinated disclosure | when the fix is released, or at 90 days, whichever comes first |

We keep you informed at each step and credit you in the advisory if you would like.

### Fixes are made in private

Security fixes are prepared in a private repository and a private advisory, never in a public pull request, so the fix does not reveal the flaw before a patched release exists. The fix is published with the release and the advisory together.

## Supported versions

Until the first release, only the latest commit on the default branch is supported. After it, the latest minor release is.

## Safe harbour

We will not take legal action against research done in good faith under this policy: you reported privately, tested only a helper and receiver you run yourself, did not access or keep other people's data, did not degrade anything for others, and gave us a reasonable time to fix the issue before publishing.

The safe harbour covers research on code you run yourself. It does **not** cover testing the hosted Musterward service: no scanning, probing, load testing or attempts to reach other people's data there. If you come across a problem with the hosted service in ordinary use, stop, report it, and we will treat the report under this policy.

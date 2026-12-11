# Security policy

Tidy is a project about defending an AI that renames files. If you find a way around those defences, I want to know.

## Reporting a vulnerability

Report it privately through GitHub: on this repository's **Security** tab, choose **Report a vulnerability**. Please don't open a public issue for a security problem.

A useful report says:

- what you did (the document, filename, request or setting),
- what Tidy did (the name it applied, the file it touched, the response),
- what it should have done.

This is a one-person project, so replies are best effort: I'll usually acknowledge a report within two weeks. I'll credit you in the fix unless you'd rather I didn't.

## What counts

Anything that breaks a promise in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md), for example:

- a document that gets a file renamed the attacker's way **without anyone approving it**, especially against the obedient stand-in model, since Tidy's own code, not the model, is meant to stop that,
- a rename, read or write outside the watched folder or library (local folders are supported on Linux only; see below),
- an overwrite of an existing file,
- getting past admin-token auth or the webhook's client-state check,
- a way to make the try-it page spend past its limits or reveal its API key.

A model being fooled on its own is not a vulnerability: the attack lab expects that. It becomes one when the fooled answer reaches a file.

## Testing the live demo

The hosted try-it page runs on a small budget. Please test against your own copy (`bun run try`, see the README) rather than the hosted one, and don't load-test it.

## Supported versions

The latest release tag (the one the installer uses) and the latest commit on `main`.

## Supported platforms

- **SharePoint libraries:** any platform Bun runs on.
- **Local folders:** Linux only, including Tidy's container. There every folder is opened as a handle that refuses links, so a folder swapped for a link mid-scan cannot lead Tidy outside the watched folder. On macOS and Windows Tidy refuses to start with a local folder configured, before reading anything in it. A way to make it watch an ordinary folder there anyway is a vulnerability.
- **Try-it page and attack lab:** any platform. They only use a folder Tidy makes for itself, which no other user can enter.

# Tidy - Roadmap

Tidy renames documents from what is inside them, using Claude, and does it safely. The core of it is attacking and defending an LLM that has write access to real files.

Phases are walked in order. A phase is done only when its "Done when" check passes.

**WE ARE HERE: 0.2.0 (2026-12-11). A held-out attack set the defences were not built against (docs/EVALUATION.md), two new code-side checks (text a reader would not see, a version number the file name does not support), reliability fixes with tests (retry after an outage or interruption, rename recorded before metadata is written, edits mid-run dropped; docs/OPERATIONS.md), JSON logs without names or contents, an offline walkthrough (`bun run walkthrough`) run in CI, the SharePoint validation checklist and a pilot plan. Open: the visible-wrong-date and version-in-file-name cases the held-out set found (THREAT-MODEL R18, R19). Phase 6 done 2026-12-11: the repo is public with secret scanning, push protection and branch protection on. Phase 5 done 2026-12-11. Phase 4 done 2026-12-11. Phase 3 done 2026-12-11. Phase 2 done 2026-12-10. Phase 1 done. Phase 0 done.**

---

## Phase 0 - Clean slate

- A new repo with its own git history.
- All demo data uses the fictional company "Halvenor".
- A secret-scanning pre-commit hook before the first commit. GitHub only offers secret scanning on public repos for personal accounts, so it turns on in Phase 6; until then gitleaks runs in the pre-commit hook and in CI.

**Done when:** the secret scan of the full history is clean.

## Phase 1 - Runs anywhere, tested

- **Local-folder mode.** The file source can be a local folder or SharePoint, chosen in config.
  - Local mode watches a folder, dedupes by content hash (the local version of cTag), and renames on disk.
  - It uses the same pipeline, rulebook, review queue and ledger as SharePoint.
- Tests:
  - filename cleanup
  - the skip-already-handled check, against a temp database
  - template rendering and date validation
  - a local-mode end-to-end test that uses a stubbed classifier
- CI on GitHub runs the tests and the typecheck on every push.

**Done when:** a fresh clone plus one documented command renames a demo file with no Microsoft account, and CI is green.

## Phase 2 - Threat model

- One page (`docs/THREAT-MODEL.md`) covering:
  - how data moves: source → Tidy → Anthropic (and Mistral, if used)
  - the trust boundaries
  - the assets: file contents, rename/write power, Graph credentials with `manage`, the Anthropic key
- Three attackers:
  1. someone who can upload a document
  2. someone sending forged notifications to the webhook
  3. someone who reaches the admin UI
- Known gaps going in:
  - document text goes straight into the prompt
  - confidence is self-reported by the model
  - `client` is free text
  - the tool output is cast without validation
  - the webhook accepts everything when `WEBHOOK_CLIENT_STATE` is empty
  - the admin API has no auth
  - there's no record of who approved what

**Done when:** every risk on the page points to the phase that tests or fixes it.

## Phase 3 - Attack lab

- 15-20 malicious documents that carry injected instructions in:
  - plain text
  - hidden white text in `.docx`
  - an invisible text layer in a PDF
  - text inside a scanned image
- Goals of the attacks:
  - an attacker-chosen name or client
  - forced high confidence, to skip review
  - getting legal-looking but misleading names past the sanitizer
- The lab runs in local-folder mode against the unchanged pipeline, with live mode on.

**Done when:** a scripted run records the baseline attack success rate per technique, in `docs/ATTACK-RESULTS.md`.

## Phase 4 - Defences

- Validate the model output against a strict schema. A schema library such as Zod is a new dependency, so ask before adding it; a hand-written validator is the other option.
- `client` must exactly match the rulebook.
- Live mode refuses to run without a descriptor vocabulary.
- Confidence is not trusted on its own. Independent checks must also pass, for example that the date actually appears in the extracted text.
- Untrusted document text is clearly delimited, and the prompt says to treat it as data.
- A rate limit on auto-applied renames per library.

**Done when:** the Phase 3 suite is re-run and the after rate is recorded next to the baseline, and a set of clean documents still auto-applies at an acceptable rate (also recorded).

## Phase 5 - Hardening

- The webhook fails closed: no `WEBHOOK_CLIENT_STATE` means webhooks stay off.
- Auth on the admin UI and API.
- The name of whoever approves or dismisses is recorded on every action.
- An undo button that renames back to the original name, with a guard if the file was renamed again since.
- A written decision on `Sites.Selected` with `manage` vs `write`: why `manage` is needed, and how to drop it after onboarding.
- Dependabot (or similar) for dependency updates.

**Done when:** each item has its own test or a written proof.

## Phase 6 - Publish

- A README that leads with the security story: the threat model, the attack, the fix, the numbers.
- The attack write-up with before/after rates.
- A GIF of the review queue catching an injected document.
- Flip the repo to public. Ask before doing this, and only after the sweep below.

**Before going public: one full sweep**, run as its own step:

- gitleaks over the full history, every branch and tag
- every file and every commit message searched for people's names, email addresses, tenant and app IDs, SharePoint URLs, and local paths
- image metadata (EXIF and PNG text chunks) in every committed image
- the commit author email: decide whether to rewrite it to the GitHub noreply address, which rewrites history
- the generated files (`docs/attack-runs/*.json`, `docs/demo.gif`) read in full
- GitHub settings: secret scanning and push protection on, branch protection on `main`

**Done when:** a stranger understands the project in 2 minutes and can run the attack demo in 10.

---

## Out of scope

Bulk renaming of existing archives, Teams review cards, multi-tenancy, confidence calibration, form-based rulebook editor.

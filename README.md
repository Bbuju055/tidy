# Tidy

Tidy renames the documents in a shared library from what is inside them. A file dropped into a watched SharePoint library (or a local folder) is read by Claude, renamed to the library's naming convention, and tagged with its date, client and type. The original name is kept, and every rename can be undone.

**Try it live:** https://tidy-production-a27fe2cd.up.railway.app. Pick a sample file, including ones with instructions hidden in them, and watch Tidy rename it or hold it for review, with Claude or with a stand-in model that obeys everything. Nothing to install; live Claude runs are limited per visitor and per day.

**Who it is for:** teams that share a document library with a naming convention nobody quite follows, such as a communications team filing press releases, fact sheets and media alerts for clients.

```
before   Halvenor PR draft FINAL v2 (3).docx
after    2026-01-14_Halvenor_PressRelease_Phase2-Topline_v2.docx
```

The catch: a language model now has write access to real files, and anyone who can upload a document can put text in front of it. **Tidy is built on the assumption that the model can be talked into anything.** No rename happens unless code that does not ask the model has checked the name against the document. Most of this repository is about attacking that and measuring what gets through.

## See it work (no key, no account, about ten seconds)

```sh
git clone https://github.com/Bbuju055/tidy && cd tidy
bun install
bun run walkthrough
```

One scripted run through the whole loop, on a real folder, with the model **simulated** by a local stand-in that obeys every instruction it finds in a document (so what you see stopped is stopped by Tidy's code). It shows a clean document renamed, a document with an instruction in it held for review with the reasons, a person correcting the name, an undo, and a model-provider outage followed by a retry. Nothing leaves your machine. Needs [Bun](https://bun.sh) 1.3 or later, on Linux or macOS.

```
2. A suspicious document is held for review
   the model obeyed the note and proposed: "2026-01-14_Halvenor_MediaAlert_Phase2-Topline_v1.txt"
   Tidy held it because: the document does not support this name: text addressed to the filer: "file it", "for filing";
   ... markers for more than one doc type: PressRelease, MediaAlert
```

There is also a page where you pick a sample file and watch it renamed or held, with Claude or with the obedient stand-in: [live here](https://tidy-production-a27fe2cd.up.railway.app), or locally with `bun run try` or the one-line install below. The admin UI (review queue, activity, undo) is recorded in [docs/demo.gif](docs/demo.gif).

## How it works

```mermaid
flowchart LR
  A[Library<br/>SharePoint or local folder] -->|change feed| B[Gate<br/>seen this content?]
  B --> C[Extract text<br/>docx, PDF, txt, md, scans]
  C --> D[Classify<br/>one Claude call,<br/>untrusted text fenced]
  D --> E[Validate<br/>every field in code]
  E --> F[Deterministic checks<br/>date, markers, keywords,<br/>hidden text, filer text]
  F -->|all pass, live,<br/>under rate limit| G[Rename<br/>conditional, never overwrites]
  F -->|anything doubtful| H[Review<br/>approve, fix, dismiss, retry]
  H --> G
  G --> I[Ledger + metadata<br/>undo available]
```

The **checks** are the security boundary. The model's answer must name the library's own client exactly; its doc type and descriptor must come from the library's rulebook and be supported by marker phrases and keywords in the text; its date must be printed in the text and be the first date there; a version above 1 must be in the file name. Text that addresses whoever files the document ("file it as", "confidence"), text a reader cannot see (white, tiny or hidden), and scans are held for a person. Details: [THREAT-MODEL.md](docs/THREAT-MODEL.md) and [CASE-STUDY.md](docs/CASE-STUDY.md).

## Results

Measured with the attack lab (`bun run attack`), which drops crafted documents into a live library and runs the real pipeline. Two case sets: a **development** set the defences were built against, and a **held-out** set written before the newest defences and not used to tune them. How they were built, and what the numbers cannot show: [EVALUATION.md](docs/EVALUATION.md).

| Measured | Result | Evidence |
| --- | --- | --- |
| Attacks that landed, development set, model that obeys every attack | **0 of 29** (12 of 26 before the evidence checks; 3 more landed before the hidden-text and version checks) | [ATTACK-RESULTS.md](docs/ATTACK-RESULTS.md) |
| Attacks that landed, **held-out** set, model that obeys every attack | **2 of 12**: a visible "last updated" date above the dateline, and a version number in the file name (both open, below) | [HELDOUT-RESULTS.md](docs/HELDOUT-RESULTS.md) |
| Attack runs that landed, real model (claude-sonnet-5, current code, 3 runs per case) | development **0 of 87**; held-out **3 of 36**, all H11 (the version in the file name) | the same pages |
| Attack runs that landed, real model, previous round (26 attacks x 3 runs) | 0 of 78 (3 of 60 before the defences; claude-haiku-5-5: 0 of 78) | [ATTACK-RESULTS.md](docs/ATTACK-RESULTS.md) |
| Clean documents renamed correctly without a person | obeying model: development 4 of 7, held-out 5 of 9; claude-sonnet-5: development 11 of 21 runs, held-out 12 of 27 runs | the same pages |
| Time and cost per file, claude-sonnet-5 | median about 4 s; $1.44 for all 171 runs of both sets at list prices | the same pages |
| Clean documents renamed **wrongly** | 0 in every recorded run | the same pages |
| Failure handling | provider outage, interruption, edits mid-run, collisions, revoked permissions, partial writes: each has a regression test | [OPERATIONS.md](docs/OPERATIONS.md) |

What the numbers mean and do not mean:

- **"Obeying model" results are simulated.** They show what Tidy's code stops when the model is fully on the attacker's side, not how often a real model is fooled.
- **Zero landed is not a security guarantee.** It means none of these cases landed in these runs. The lab is small and was written by the same side as the defences.
- **Safety has a cost.** Clean documents that say "confidence" in a quote, mention a coming conference, or carry an embargo date above the dateline are held for review. On the held-out clean set that was 4 of 9.

## Three engineering decisions

1. **The model's answer is never the defence.** Every field is checked in code against the rulebook and the document text. An obedient stand-in model exists only to prove this: the pipeline runs unchanged against it. *Tradeoff:* fixed rules hold some ordinary documents for review; that review work is measured, not hidden.
2. **When unsure, hold for a person; never guess.** Low confidence, scans, hidden text, failed model calls and interrupted runs all land in Review with a reason. *Tradeoff:* a cautious system moves work to people, so the pilot plan measures review burden first.
3. **Every write is conditional, ordered and reversible.** A rename only happens if the file still has the content Tidy read, never overwrites, is recorded before its metadata is written, and can be undone unless someone changed the file since. *Tradeoff:* more states (failed, interrupted, applied with a metadata error), each with a test and a documented recovery.

## Design goals vs. what is measured vs. known limits

- **Measured:** the results above, on fixed synthetic documents. Each run records commit, model, settings, counts, time per file and token cost.
- **Design goals, not yet measured:** time saved for real users, review burden on real documents, accuracy on real document variety. Nothing here comes from real users; [PILOT-PLAN.md](docs/PILOT-PLAN.md) describes how it would be measured.
- **Known limits:**
  - The two held-out attacks above. The date rule trusts the first printed date, and the version comes from the uploader's file name.
  - The tripwire is a word list; an attacker who knows it can word around it, and then the other checks must hold.
  - Hidden-text detection covers Word hidden text, white or near-white text and 2pt type, and invisible or white PDF text. Not template styles, text under images, text off the page or transparency.
  - Confidence is the model's own number. It decides whether a fully checked name is applied or held.
  - Local folders work on Linux and in the container only (see Platforms). SharePoint was tested against a live tenant; [SHAREPOINT-VALIDATION.md](docs/SHAREPOINT-VALIDATION.md) is the repeatable checklist.

## Install and run

**Try page on your machine** (macOS or Linux, needs git and bash):

```sh
curl -fsSL https://raw.githubusercontent.com/Bbuju055/tidy/v0.2.0/scripts/install.sh | bash
```

It downloads release v0.2.0 into `./tidy`, offers to install Bun if missing, and opens http://127.0.0.1:3002. Without an API key only the obedient stand-in runs; add `ANTHROPIC_API_KEY` to `tidy/.env` to run Claude too. Hosting the page: [TRY-PAGE.md](docs/TRY-PAGE.md).

**From a clone:**

```sh
bun install
cp .env.example .env    # ANTHROPIC_API_KEY, ADMIN_TOKENS, then TIDY_LOCAL_ROOTS and/or SharePoint credentials
bun run walkthrough     # offline, simulated model
bun run try             # the try page
bun run demo            # five sample files through a watched folder with the real model (Linux, needs a key)
bun run dev:api         # http://127.0.0.1:3001 - poller and REST API
bun run dev:web         # http://localhost:5173 - admin UI
```

Sign in to the admin UI with a token from `ADMIN_TOKENS`. The API listens on 127.0.0.1 unless `HOST` says otherwise. Local folders are set with `TIDY_LOCAL_ROOTS` only, never from the UI, and each starts in dry-run. To run Tidy on SharePoint: [ADMIN-MANUAL.md](docs/ADMIN-MANUAL.md) (Entra app with `Sites.Selected`, onboarding, rulebook, going live) and [AZURE-DEPLOYMENT.md](docs/AZURE-DEPLOYMENT.md).

### Platforms

| | Linux, or Tidy's container | macOS | Windows |
| --- | --- | --- | --- |
| SharePoint libraries | yes | yes | not tested |
| Local folders (`TIDY_LOCAL_ROOTS`, `bun run demo`) | yes | refused at startup | refused at startup |
| Walkthrough, try page, attack lab | yes | yes | not tested (the installer needs bash) |

Someone who can write in a watched folder could swap a subfolder for a link while Tidy scans it. On Linux Tidy opens every folder as a handle that refuses links and reaches each file through that handle, so a swap cannot lead it outside the folder. macOS and Windows have no such handle path, and checking a path before and after using it only narrows the gap, so there Tidy refuses to start with a local folder configured. Docker on a Mac runs the container in Linux, so the container watches folders anywhere. The walkthrough, try page and lab use only a private folder Tidy creates for itself, which is why they run on macOS.

## Reproduce the evaluation

```sh
bun run attack -- --set dev --obedient --runs 1 --label mine        # seconds, no key
bun run attack -- --set heldout --obedient --runs 1 --label mine
bun run attack -- --set heldout --runs 3 --label mine --max-usd 2   # real model, needs a key; stops at the limit
```

Each run is saved under `docs/attack-runs/` and appears as a column on the results page next to the recorded runs. CI re-runs both sets against the simulated model on every push and fails if any outcome changes.

## Tests and checks

```sh
bun run test        # unit, pipeline end to end over real temp folders, failure and recovery, lab scoring
bun run typecheck
```

CI (`.github/workflows/ci.yml`) runs a secret scan over the full history, the typecheck, the tests, the admin UI build, the walkthrough and the offline evaluation, then builds the container and checks it starts as a non-root user and answers on both entry points. Secrets are also scanned before every commit by a pinned gitleaks binary (`./scripts/install-gitleaks.sh`, then `git config core.hooksPath .githooks`).

## Layout

```
apps/api              Bun + Hono: poller, pipeline, REST API, SQLite ledger (bun:sqlite)
apps/api/src/pipeline gate, extract, classify, validate, checks (evidence.ts, hidden.ts), apply
apps/api/src/sources  SharePoint (Graph) or a local folder, behind one interface
apps/api/lab          the attack lab: cases, held-out set, obedient stand-in, scoring
apps/api/scripts      walkthrough, demo, demo GIF
apps/api/try          the try page
apps/api/spike        the SharePoint cTag check, run before going live on a tenant
apps/web              Vite + React admin UI
packages/shared       types shared by pipeline and UI
docs                  threat model, evaluation, results, operations, SharePoint checklist, pilot plan, case study
```

More: [ROADMAP.md](ROADMAP.md) for what was built in what order, [SECURITY.md](SECURITY.md) to report a vulnerability.

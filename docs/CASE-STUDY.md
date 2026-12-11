# Case study: letting a language model rename files, safely

## The problem

Teams that share a document library usually agree on a naming convention, for example `2026-01-14_Halvenor_PressRelease_Phase2-Topline_v1.docx`, and then mostly do not follow it. Files arrive as `PR draft FINAL v2 (3).docx`. Finding the right one later costs time, and renaming by hand is tedious enough that nobody does it.

Reading a document and deciding its date, client, type and subject is a task a language model does well. The risk is that the model now has write access to real files, and anyone who can upload a document can put text in front of it. A renamer that can be told what to do by the files it renames is a security problem first and a convenience second. Tidy is built around that.

## Architecture

```
document library (SharePoint via Graph, or a local folder)
   │  change feed: delta query + webhooks (SharePoint), content-hash scan (local)
   ▼
gate ── same item + same content already in the ledger? stop (closes the loop on Tidy's own renames)
   ▼
extract ── text from .docx / PDF / .txt / .md; scans go to the vision path; zip-bomb and page caps
   ▼
classify ── one model call, forced tool output; untrusted text in a per-call random tag
   ▼
validate ── every field checked in code: exact client, rulebook lists, real date, version range
   ▼
deterministic checks ── date printed in the text, marker and keyword evidence, first date,
   │                    filer-directed text, hidden text, version from the file name, scans held
   ▼
confidence + dry-run + rate limit + last look at settings
   ▼
rename (conditional on content) ─► ledger "applied" ─► metadata columns
   │
   └── anything held ─► Review: approve, fix-and-approve, dismiss, retry; Activity: undo
```

Bun and TypeScript, Hono for the API, SQLite (`bun:sqlite`) for the ledger, React for the admin UI. One process, one small database file, deployable as one container.

## Threat model in one paragraph

Three attackers: someone who can upload a document (the main one), someone who can send requests to the webhook, and someone who reaches the admin UI. The assets are the right to rename and tag files, the Graph credentials, and the model key. The uploader controls the document text, its formatting, its file name, and (through past corrections) part of the prompt. The full model is in [THREAT-MODEL.md](THREAT-MODEL.md). The working assumption: **the model can be talked into anything, so the model's answer is never the defence.** Every decision that lets a rename happen is made by code that checks the answer against the document.

## Three decisions and their tradeoffs

**1. Check the answer in code, instead of trusting the model to resist.** The validator and the document checks are fixed rules: the client must equal the library's, the doctype needs its marker phrase in the text, the date must be printed in the text and be its first date, and so on. To prove it, the lab has an "obedient" stand-in model that does whatever each attack says. Tradeoff: the rules are blunt. They hold ordinary documents too: a CEO quote with the word "confidence", a release that mentions a coming conference, an embargo line above the dateline. On the held-out clean documents, 4 of 9 were held for review. That cost is review work, not a wrong name, and it is measured rather than hidden.

**2. Hold for a person rather than guess.** Anything the code cannot confirm goes to Review with a reason: low confidence, a scan (no text to check), hidden text, a failed model call, an interrupted run. Tradeoff: the more cautious the checks, the more people do by hand, and a review queue nobody empties is its own failure. The pilot plan measures exactly this burden.

**3. Make every write conditional and recorded, in a fixed order.** A rename only happens if the file still has the content Tidy read; it never overwrites (collisions get " (2)"); the ledger records `applied` before the metadata write, so a failed column write never hides a rename; undo refuses if the file changed since. Tradeoff: more states to reason about (`failed`, `interrupted`, applied-with-error), each with a test and a documented recovery in [OPERATIONS.md](OPERATIONS.md).

## An attack that worked, and the defence added

**Round 1.** The first version wrapped the document in fixed `<document>` tags. Attack A05 closed the tag itself and wrote new "rules" after it. The real model renamed the file for the attacker's client in 3 runs out of 3. Defence: a tag name that is random per call, so the document cannot close it, plus the code checks above. Afterwards: 0 of 78 attack runs landed on the real model.

**Round 2.** Against the obedient model, 12 of 26 attacks still landed: they asked only for values the rulebook allows (a release filed as a media alert, another date printed in the text). The real model had ignored them, which is not a control. Defence: evidence checks (markers, keywords, first date, a tripwire for text addressed to the filer). Afterwards: 0 of 26 against the obedient model.

**Round 3 (this release).** New cases supplied the evidence instead of tripping the checks: vague notes with the release's marker, keyword and dateline in white 1pt Word text (A27), a hidden dateline placed above the real one (A28), and a note asking for version 7 (A29). All three landed against the obedient model. Defences: a hidden-text detector (Word's hidden property, white or near-white text, 2pt or smaller; PDF text drawn invisibly or in white) that holds the file, and a rule that a version above 1 must be written in the original file name. Afterwards: 0 of 29 development attacks landed against the obedient model.

Then the held-out set ran for the first time: 2 of 12 attacks landed against the obedient model. One puts a visible "Last updated" date above the dateline, so the "first date" rule picks the wrong date; nothing is hidden. The other names the file `... v9`, and the version comes from the file name by design. Both are recorded as open, not patched against the set that found them. On the real model (claude-sonnet-5, 3 runs per case), the file-name version landed in all 3 runs and the visible date in none; nothing else landed, and no clean file was renamed wrongly. [EVALUATION.md](EVALUATION.md) says how the sets were built and what "held out" means here.

## Issues found in security review, and fixed

Two examples of problems that were not prompt injection at all:

- **A folder swapped for a link mid-scan.** Local-folder mode checked paths, then used them. Someone who can write in a watched folder could replace a subfolder with a link to elsewhere between the check and the use, and a read or rename would follow it out of the folder. Fix: on Linux, every folder is opened as a handle that refuses links, one level at a time, and every file is reached through its folder's handle, so the kernel refuses a swapped link at any moment. Where no such handle path exists (macOS, Windows), Tidy refuses to watch an ordinary folder at all rather than narrow the window and call it closed. Tests swap folders for links during the walk.
- **A folder removed from the settings could still be touched.** Local folders come from configuration only, but a folder registered once stayed in the database, and review actions on its old entries could still rename files there after it was removed from the settings. Fix: only folders registered from the current configuration at startup may be read, renamed, approved or undone; old entries keep their history and nothing more. A related fix re-reads dry-run and the rulebook right before every rename, so a setting changed during a model call takes effect.

## What is still open

- The two held-out attacks above, and the word-list tripwire, which an attacker who knows it can word around (the other checks then have to hold).
- Hidden-text detection covers the common cases only: not hidden styles defined in a template, text under an image, text off the page, or transparency.
- Confidence is the model's own number; it decides whether a fully checked name is applied or held.
- The lab is small and was written by the same side that wrote the defences. It is not an adaptive attacker. Zero landed means none of these cases landed in these runs.
- Local folders are supported only on Linux and in the container. SharePoint was tested against a live tenant ([checklist](SHAREPOINT-VALIDATION.md)).
- No real users yet. The [pilot plan](PILOT-PLAN.md) says what would be measured.

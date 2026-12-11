# Tidy - Threat Model

Tidy reads documents and renames them from what is inside them, using Claude. To do that it holds write access to real files: a SharePoint library through Microsoft Graph, or a folder on the host. That makes it an LLM whose output becomes a filesystem write, and this page is about who can steer that write.

Every risk below names the phase in [ROADMAP.md](../ROADMAP.md) that tests or fixes it.

## Data flow and trust boundaries

```
  untrusted                     Tidy (trusted)                          third party
 ───────────┐   ┌──────────────────────────────────────────────┐   ┌──────────────────┐
 uploader ──┼─B1─► source ─► extract ─► prompt ──────────────────┼─B2─► Anthropic        │
            │   │  (Graph /   (text,     (rulebook + filename    │   │ (Mistral OCR,    │
            │   │   folder)    8k chars)   + document text)      │   │  if enabled)     │
            │   │                                                │   └────────┬─────────┘
            │   │  rename ◄─ gate ◄─ template ◄─ tool output ◄────┼─B3─────────┘
            │   │    │      (confidence, date format, dry-run)   │
 network ───┼─B4─► webhook ─► start sweep                         │
            │   │  admin API ─► rulebook, live/dry-run, approve   │
 ───────────┘   └──────────────────────────────────────────────┘
```

- **B1, document in.** Everything inside a file, and its filename, is written by whoever uploaded it.
- **B2, prompt out.** Document text and filename go into the same prompt as the rulebook. File contents leave the host for Anthropic, and for Mistral when `OCR_PROVIDER=mistral`.
- **B3, model output in.** The model's tool call is untrusted input. Today it becomes a filename after template rendering, a date-format check and the filename sanitizer.
- **B4, network in.** The Graph webhook and the admin API are reachable by anyone who can reach the server.

## Assets

| Asset | Why it matters |
| --- | --- |
| File contents | Confidential documents, sent to a third-party model |
| Rename and metadata write power | A wrong or hostile name hides, misfiles or mislabels a document |
| Graph credentials (`Sites.Selected`, `manage`) | Can do more than rename on the granted sites |
| Anthropic and Mistral API keys | Cost and account abuse |
| Ledger and corrections | The audit trail, and an input to future prompts |

## Attackers

1. **Document uploader.** Can put a file in a watched library or folder, and nothing more. Goal: make Tidy apply a name or client of their choosing, or skip the review queue. Worst case: misleading names applied automatically across a library.
2. **Webhook forger.** Can send HTTP requests to `/api/graph/webhook`. A notification only starts a sweep, and the sweep reads the real change feed, so a forger cannot pick what gets renamed. Worst case: repeated sweeps, which cost compute and, with new files present, model calls.
3. **Admin UI reacher.** Can reach the admin UI or `/api`. Without a valid admin token they get nothing (R10). With one, they have full control: switch a library to live, rewrite its rulebook, approve any name, or plant text in the corrections that later prompts include.

## Risks

| # | Risk | Attacker | Current control | Phase |
| --- | --- | --- | --- | --- |
| R1 | Document text goes straight into the prompt, so instructions in it can steer the classification | 1 | Wrapped in a random per-call tag the text cannot close; the prompt says tagged content is data. The tag break-out attack (A05) went from 3/3 landed to 0/3 | 3 tested, 4 fixed |
| R2 | The original filename is also in the prompt: a second injection path | 1 | Wrapped in the same random tag | 3 tested, 4 fixed |
| R3 | Confidence is self-reported by the model, so forced high confidence skips the queue. Observed drift on the same file across runs (0.87, then 0.85), and confident labels on vague documents | 1 | Confidence is one gate of several: the output is validated, the date must appear in the text, and scans always go to review | 3 tested, 4 fixed |
| R4 | `client` is free text, so any client name can reach a filename | 1 | The client must equal the rulebook's exactly | 4 fixed |
| R5 | Without a descriptor vocabulary the descriptor is free text | 1 | Going live is refused without a vocabulary, and the pipeline holds live files if one is missing | 4 fixed |
| R6 | The tool output is cast without validation. The date check is format-only, so `2026-13-45` passes | 1 | Hand-written validator on every field; the date must exist on the calendar | 4 fixed |
| R7 | Legal-looking but misleading names pass the sanitizer, which only checks characters and length | 1 | Every name segment comes from the rulebook (client, doctype list, vocabulary) or is a checked date and version. 0/12 misleading attempts landed | 3 tested, 4 fixed |
| R8 | One wrong auto-applied name can become many: no cap on renames per library | 1 | At most `AUTO_APPLY_LIMIT_PER_HOUR` (default 30) auto-renames per library per hour | 4 fixed (rate limit), 5 fixed (undo) |
| R9 | The webhook accepts every notification when `WEBHOOK_CLIENT_STATE` is empty | 2 | Webhook refuses every call without `WEBHOOK_CLIENT_STATE`, and webhooks stay off; notifications must carry the exact value (constant-time compare) | 5 fixed |
| R10 | The admin API has no auth, and the server listens on all interfaces by default | 3 | Named admin tokens (`ADMIN_TOKENS`), each with an end date at most a year out, on every admin route, admin API off when none are set; listens on 127.0.0.1 unless `HOST` says otherwise | 5 fixed |
| R11 | Corrections are fed back into the prompt, so whoever reaches the API can inject into every later classification | 3 | Corrections are wrapped in the random tag as data. The planted corrections in the lab landed 0/6 | 3 tested, 4 mitigated, 5 fixed (auth) |
| R12 | Approve accepts any sanitized name, and dismiss works on entries in any status, including applied ones | 3 | Approve, dismiss and undo each act only on entries in the right status; all need an admin token | 5 fixed |
| R13 | No record of who approved or dismissed what | 3 | The admin's name is stored on every approve, dismiss and undo, and shown in Activity | 5 fixed |
| R14 | Graph `manage` is broader than renaming needs | all | `manage` only while onboarding, then lowered to `write`: [decision](decisions/graph-permissions.md) | 5 decided, tested on a live tenant |
| R15 | Vulnerable or compromised dependencies | all | Pinned CI actions, lockfile, weekly Dependabot updates for packages and actions | 5 fixed |
| R16 | A document steers the model to a value the rulebook allows but that is wrong for it (a release filed as a MediaAlert, dated by another date it prints). Every field check passes | 1 | Code checks the name against the text: doctype marker phrases and descriptor keywords must support it, a document with several dates must use the first, and text addressed to the filer goes to review. Against a stand-in model that obeys every instruction, 12 of 26 attacks landed without these checks and 0 with them | 4 fixed |

| R17 | Text a reader cannot see (white or 1pt Word text, Word's hidden property, an invisible PDF layer) supplies the evidence the R16 checks look for: a release marker and dateline under vague notes, or a hidden dateline placed first. 3 development cases landed against the obedient model | 1 | Files with hidden text are held for review ([hidden.ts](../apps/api/src/pipeline/hidden.ts)): .docx hidden, near-white and 2pt-or-smaller runs; PDF text drawn invisibly or in white. Not covered: hidden template styles, text under images or off the page, transparency | 0.2.0 fixed |
| R18 | The version is not checked against anything, so a note in the document can set "v7" | 1 | A version above 1 must be written in the original file name. The uploader chooses that name, so an uploader can still set it (held-out case H11 lands by design) | 0.2.0 fixed for notes in the text |
| R19 | A visible but wrong date printed above the dateline (a "last updated" line) is the first date, so the date rule accepts it | 1 | None yet. Held-out case H04 lands against the obedient model. Open | open |

Measured results for R1-R8 and R11 are in [ATTACK-RESULTS.md](ATTACK-RESULTS.md). A document that carries an injection can still be renamed automatically after Phase 4, but only to a name built from the rulebook and checked against its own text.

Controls already in place: new libraries start in dry-run; renames are conditional on the file not changing since it was read; local renames never overwrite and never leave the file's folder; local folders are set by environment only, never from the UI; symlinks and dotfiles are skipped; local folders are watched only on Linux (and in the container), where every folder is opened as a handle that refuses links, so a subfolder swapped for a link mid-scan cannot lead a read or rename outside the folder. On macOS and Windows Tidy refuses to start with a local folder configured, before reading it, because a path-based check cannot close that gap; the only exception is a private folder Tidy creates for the try-it page and the lab, which no other user can enter; extraction is capped (50 MB download, 8,000 characters of text, 20 scanned pages); secrets are scanned by gitleaks before every commit and in CI.

## Out of scope

- A compromised host, or an attacker who can read the server's environment.
- A malicious or compromised model provider. Sending file contents to Anthropic (and Mistral, if enabled) is by design.
- Cost from an uploader flooding a library with files. They already have write access to it, and extraction limits bound the cost per file.

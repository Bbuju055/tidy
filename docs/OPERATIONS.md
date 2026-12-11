# Operations: failures, recovery and logs

What Tidy does when something outside it fails, or when it stops halfway, and how each case gets back to a known state. Every row in the first table has a regression test in `apps/api/test/local-pipeline.test.ts` (section "failure and recovery") unless it says otherwise.

## Failure scenarios

| What fails | What Tidy does | What is left behind | How it recovers |
| --- | --- | --- | --- |
| **Model provider down** (5xx, 529 overloaded, timeout, key refused) | The SDK retries twice, then the file is marked `failed` with the error. The sweep carries on with the next file | The file, unrenamed. A `failed` entry in Review | Press **Retry** in Review (`POST /api/review/:id/retry`) once the provider is back, or name the file by hand. The file is unchanged, so no sweep picks it up again on its own |
| **Tidy stops mid-run** (crash, deploy, container restart) | At the next start, every entry still `seen` or `in_progress` is moved to Review as `interrupted` | The file, renamed or not, depending on where it stopped | **Retry** runs the pipeline again. **Approve** works too: if the rename had already happened, approving keeps the name the file already has; it never adds a "(2)" |
| **The file is edited while it is being classified** | The rename is conditional on the file's change tag (eTag, or mtime and size locally), so it is refused. The entry is `dropped` | The edited file, unrenamed | Nothing to do: the edit comes back through the change feed as a new version and is processed normally |
| **The target name is taken** | The rename retries with " (2)" up to " (6)". It never overwrites another file | Both files | Nothing to do. After six collisions the file goes to Review |
| **The rename is refused** (permission revoked, file locked, Graph outage) | The entry goes to Review with the error. Nothing was renamed | The file, unrenamed | Fix the permission, then approve or retry |
| **A library's listing fails** (credentials revoked, folder gone) | That library is skipped for this sweep and a `library.sweep_failed` event is logged. Other libraries carry on | Nothing | Fix the credentials or the folder; the next sweep resumes from the stored cursor |
| **A local folder is removed from `TIDY_LOCAL_ROOTS`** | It is never read, renamed, approved or undone again after the restart. Its history stays in the ledger | The files as they were | Add it back to the settings to manage it again (test: "a folder removed from the settings") |
| **An admin token expires or is removed** | Requests with it get 401. Tidy warns at startup about tokens ending within two weeks | Nothing | Issue a new token in `ADMIN_TOKENS` and restart (tests: `auth.test.ts`) |
| **Dry-run switched on, or the rulebook edited, while a file is being classified** | The last look before writing sees it: the file goes to Review instead of being renamed | The file, unrenamed | Approve from Review if the proposal is right |

## When the rename succeeds but the next write does not

Applying a name is three steps, in this order:

1. **Rename the file**, conditional on its content not having changed.
2. **Record the entry as `applied`** in the ledger, with the final name.
3. **Write the metadata columns** (DocType, Client, DocDate, OriginalName) on SharePoint. Local folders have no columns, so this step does nothing there.

The order is chosen so that the ledger never claims a rename that did not happen, and never loses one that did:

- **Step 3 fails** (a Graph outage, say). The file keeps its new name. The entry stays `applied` with the error "renamed, but writing the metadata columns failed", so it shows in Activity and **Undo still works** (undo renames back and empties the columns). The columns stay empty until someone fills them in SharePoint, or undoes and approves again. Tidy does not retry the column write by itself.
- **Step 2 fails, or Tidy stops between steps 1 and 2.** The file has its new name but the ledger still says `in_progress`. At the next start the entry is moved to Review as `interrupted`. The renamed file has the same content, so the change feed does not create a second entry for it. Approving it keeps the name already on the file. Retry is also safe: it recognises that the file already has the target name.
- **Undo, step "empty the columns", fails.** The original name is already back, so the entry is marked `undone` with the error "original name restored, but clearing Tidy's columns failed", and the API answers 502 so the person sees it.

## Operational logs

Tidy writes one JSON object per line to stdout and stderr, so a log tool can filter by `event`, `library` and `entry` (the ledger id). Example:

```json
{"time":"2026-12-12T09:14:03.120Z","level":"info","event":"pipeline.finished","library":"local-2c742f49d0f5bf3c","entry":41,"outcome":"needs_review","ms":1840,"reason":"hidden_text"}
```

| Event | When |
| --- | --- |
| `gate.passed`, `gate.dropped` | A file entered the pipeline, or was skipped as already handled |
| `model.called` | One classifier call: model, duration, input and output tokens |
| `pipeline.finished` | Every run ends with exactly one: `outcome` (applied, needs_review, failed, dropped), duration, and a short `reason` code |
| `entry.retry` | A person retried an entry |
| `library.sweep_failed` | A whole library could not be read this sweep |
| `subscription.*`, `graph.throttled`, `graph.delta_expired` | Webhook subscriptions and Graph throttling |

**What is never logged:** file names, proposed names, document text, model output, error messages, tokens or keys. A file name can be personal data on its own, and an error message can quote one, so an error appears only as its class and status or system code (`OverloadedError 529`, `Error ENOENT`). The ledger already holds names, reasons and full error messages for the admins allowed to see them; a log line points at the ledger entry instead. A test drops a file named after a person, with private text in it, and checks that neither appears in any log line.

Startup messages (which folders are watched, which admin tokens end soon) are plain text and name the configured folder and the token's owner, because the operator needs them.

## Health

`GET /api/health` is open (it carries no file data) and reports whether Graph credentials work, whether webhooks are on, and how many local folders are watched. It does not check the model provider; a provider outage shows as `failed` entries and `pipeline.finished` events with `outcome: "failed"`.

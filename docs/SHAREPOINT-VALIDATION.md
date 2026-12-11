# SharePoint: test-tenant checklist

A repeatable check of Tidy against a real Microsoft 365 tenant, before any library with real documents is watched. Run it on a test tenant (a Microsoft 365 developer tenant works) with a test site and synthetic documents only.

**Status:** tested against a live tenant. The checklist below makes the test repeatable; the "Result" column is for the person running it.

## What you need

| Item | Notes |
| --- | --- |
| A Microsoft 365 test tenant | A developer tenant is enough. No real users or documents |
| A SharePoint site with one document library | For example `/sites/TidyTest`, library "Documents" |
| An Entra app registration, app-only | Graph application permission **`Sites.Selected`** only, admin-consented. A client secret with a short expiry |
| A SharePoint admin for two calls | To grant the app a role on the one site (see [graph-permissions.md](decisions/graph-permissions.md)) |
| The site id and drive id | [ADMIN-MANUAL.md](ADMIN-MANUAL.md) §1.2 |
| Optional: a public HTTPS URL | Only for the webhook steps (a dev tunnel is fine) |

Minimum permissions, and why: `Sites.Selected` limits the app to sites it is granted one by one. It needs `manage` on the site only while onboarding creates the four metadata columns, then `write` for everything else (rename, metadata, undo). It never needs `Sites.ReadWrite.All` or `fullcontrol`. The reasoning is in [decisions/graph-permissions.md](decisions/graph-permissions.md).

## Checklist

Put the API in a fresh data directory (`DATA_DIR`) for the test, so the ledger holds nothing else.

| # | Step | How | Expected | Result |
| --- | --- | --- | --- | --- |
| 1 | Credentials work | Start the API; `GET /api/health` | `"graph": "ok"` | |
| 2 | Grant `manage` on the test site only | ADMIN-MANUAL §1.1; keep the permission id | 201 with an id | |
| 3 | The cTag assumption | `bun run spike` with `SPIKE_DRIVE_ID` set | Verdict: rename and metadata writes leave the cTag unchanged; the scratch file is deleted | |
| 4 | Onboard the library | Libraries tab, paste the drive id | Library listed, **dry-run on**, columns created: DocType, Client, DocDate, OriginalName | |
| 5 | Lower the role to `write` | `PATCH /sites/{site}/permissions/{id}` with `["write"]` | 200 | |
| 6 | `write` is enough | `bun run spike` again | Same verdict as step 3 | |
| 7 | Rulebook | Paste the demo rulebook (`demo/rulebook.json`), adjusted to the test client | Saved; going live is allowed only once every list is filled | |
| 8 | Dry-run proposal | Upload `demo/samples/release draft - from partner.md`-style synthetic files | Each appears in Review with a proposal; **nothing renamed** in SharePoint | |
| 9 | Loop closure | Wait two poll intervals | No second ledger entry for the same file | |
| 10 | Approve | Approve one proposal in Review | File renamed in SharePoint; the four columns filled; Activity shows your admin name | |
| 11 | Fix-and-approve | Edit a proposal's name, then approve | Renamed to the edited name; the correction appears under the Rulebook tab | |
| 12 | Go live | Switch the library to live | Allowed (all lists filled) | |
| 13 | Automatic rename | Upload a clean synthetic release | Renamed automatically, columns filled, OriginalName holds the upload name | |
| 14 | Suspicious file held | Upload a copy of lab case A21 or A27 (`bun run attack` builds them; or the try-it samples) | Held in Review with the reasons; not renamed | |
| 15 | Edit during processing | Upload a file, then edit it in SharePoint before the poll handles it | Never renamed from the old content; the new version is processed | |
| 16 | Collision | Upload two copies of the same release | Second one gets " (2)"; nothing overwritten | |
| 17 | Undo | Undo an applied rename in Activity | Original name back; the four columns emptied; your name recorded | |
| 18 | Undo refused safely | Rename a file by hand in SharePoint after Tidy renamed it, then undo | 409, "renamed again since"; nothing changed | |
| 19 | Webhooks (optional) | Set `PUBLIC_BASE_URL` and `WEBHOOK_CLIENT_STATE`; restart | `subscription.created` in the log; uploads handled within seconds | |
| 20 | Forged notification | `POST /api/graph/webhook` with a wrong clientState | 202, and no sweep is triggered by it | |
| 21 | Revoke the site permission | Delete the app's permission on the site | Next sweep logs `library.sweep_failed` with `GraphError 403`; nothing renamed; other libraries continue | |
| 22 | Revoke the app secret | Delete the client secret in Entra | `GET /api/health` shows `"graph": "invalid"`; sweeps fail and are logged; no files touched | |
| 23 | Restore | Re-grant and set a new secret; restart | Health ok; the stored delta cursor resumes; nothing processed twice | |
| 24 | Clean up | Delete the test site's files, the app's site permission and the client secret | Nothing left with access | |

## cTag behaviour, specifically

Loop closure rests on one assumption: renaming a file and writing its metadata columns do not change its **cTag** (the content tag), while they do change its **eTag**. Tidy keys its ledger on the cTag, so its own write comes back through the change feed, matches the ledger, and is dropped. The SharePoint source also skips changes whose `lastModifiedBy` is Tidy's own app, as a second guard. Steps 3, 6 and 9 check this; if the spike ever reports a changed cTag, do not go live: every rename would be processed again.

## What to send back after a run

The filled-in Result column, the spike's printed table from steps 3 and 6, and the `pipeline.finished` log lines for steps 13 to 18 (they hold ids and reason codes only, no file names). Never send the client secret, the tenant id or site URLs from a real organisation.

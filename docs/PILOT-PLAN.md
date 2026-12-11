# Pilot plan

A small, time-boxed trial of Tidy on one real document library, to find out whether it saves time without costing trust. It produces numbers; until a pilot has run, Tidy has none of these numbers and makes no claim about them.

## Scope

| | |
| --- | --- |
| Library | One SharePoint library with an agreed naming convention, about 50 to 300 new files a month |
| People | The 2 to 5 people who upload and name files there today, and one admin |
| Length | 4 weeks: 1 week of measurement without Tidy, 1 week in dry-run, 2 weeks live |
| Data | Real documents stay in the tenant. Only text extracts go to the model provider, under the organisation's agreement with it. No document text leaves the pilot in reports |
| Model | One model, fixed for the pilot; its version and the rulebook are recorded at the start and at every change |

Before the pilot: run the [test-tenant checklist](SHAREPOINT-VALIDATION.md) on a test site, then repeat steps 1 to 9 on the pilot site in dry-run.

## What to measure

| Measure | How | Source |
| --- | --- | --- |
| Time to a correct name, without Tidy | For week 1, uploaders note the start and end of naming and filing each document (or a sample of 20) | A short form |
| Time to a correct name, with Tidy | Upload time to the `applied` event; for held files, upload time to the approval | Ledger `created_at`, `updated_at`; `pipeline.finished` log events |
| Processing time per file | `ms` on `pipeline.finished`; `ms` on `model.called` | Logs |
| Review burden | Files held for review per week, and minutes a person spends per held file (timed for a sample) | Ledger statuses; a sample timed by hand |
| Manual corrections | Fix-and-approves (approved under a different name than proposed) | The corrections table, `GET /api/libraries/:id/corrections` |
| Wrong automatic renames | Applied files a person later undid or renamed by hand. Each one is read and its cause noted | Ledger `undone` entries; a weekly comparison of final names with SharePoint |
| Failures | `failed` entries, and their causes | Ledger and logs |
| Model cost | Sum of tokens on `model.called` at the provider's price | Logs |
| Trust | Two questions at the end: "Would you keep it on?" and "Did it ever rename something you had to fix?" | A short survey |

**Time saved** is estimated, not measured directly: (baseline minutes per file x files Tidy renamed automatically) minus (minutes spent on held files and on fixing wrong renames). Report the inputs next to the estimate, so anyone can redo the arithmetic.

## Decision rules, set before it starts

- **Stop at once** if any automatic rename puts another client's name, or a date not in the document, on a file. Look at the ledger entry, add a lab case for it, fix, and restart the live phase.
- **Stay in dry-run** if more than 1 in 20 dry-run proposals would have been wrong.
- **Call it worth keeping** if wrong automatic renames are under 1 in 100, people spend less total time than in week 1, and most users answer yes to the first question.
- **Tune the rulebook only between weeks**, and record each change. Never change the confidence threshold or a check to make a weekly number look better without saying so in the report.

## The report

One page: the measures above for each week, every wrong automatic rename with its cause, every rulebook change, the cost, and what would have to change before a second library. Real file names and document text stay out of it; refer to ledger entry ids.

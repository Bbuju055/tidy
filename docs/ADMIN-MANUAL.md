# Admin manual

How to set up and operate the auto-naming service, start to finish. Written for the person who administers SharePoint and owns the naming conventions - no code required beyond copy-pasting terminal commands.

> **Honesty box - what works end-to-end today**
>
> With credentials in place, the full loop (watch → dedupe → read → classify → propose/apply) works for **`.docx`, `.pdf`, `.txt`, `.md`, and images (`.png`/`.jpg`)** - including scans: documents with no text layer are read by Claude vision by default, or by Mistral OCR if configured (§8). Files that can't be read confidently route to the Review queue; nothing is ever renamed on a guess. Detection is polling by default; instant webhook detection activates when you give the API a public URL (§7). Fix-and-approves are recorded and fed back to the classifier (§9). Details in [Current limitations](#current-limitations). Verified against a real tenant 2026-07-10: spike passed (outcome A), 20 real documents classified, review-approved renames applied, loop closure confirmed.

---

## 1. One-time setup

### 1.1 Register the Entra app (your Microsoft 365 admin does this once)

1. [Entra admin center](https://entra.microsoft.com) → **App registrations** → **New registration**. Name it e.g. `Tidy`. Single tenant. No redirect URI.
2. On the app's overview page, copy the **Application (client) ID** and **Directory (tenant) ID**.
3. **Certificates & secrets** → new client secret → copy the **value** immediately (shown once).
4. **API permissions** → **Add a permission** → Microsoft Graph → **Application permissions** → `Sites.Selected` → add → **Grant admin consent**.

`Sites.Selected` means the app can touch **nothing** until a site is explicitly granted to it - that's the point. Grant it **manage** on your test site (the app provisions metadata columns at onboarding, which `write` does not allow; needs an admin token with `Sites.FullControl.All`, e.g. via [Graph Explorer](https://developer.microsoft.com/graph/graph-explorer)):

```
POST https://graph.microsoft.com/v1.0/sites/{site-id}/permissions
{
  "roles": ["manage"],
  "grantedToIdentities": [
    { "application": { "id": "<client-id>", "displayName": "Tidy" } }
  ]
}
```

`manage` is only needed while a library is onboarded. Afterwards, lower the grant to `write`: see [the Graph permissions decision](./decisions/graph-permissions.md) for why and how.

### 1.2 Find your site-id and drive-id

You'll need these for the spike and for onboarding. In Graph Explorer (or any authed client):

```
# site-id from the site URL:
GET https://graph.microsoft.com/v1.0/sites/{hostname}:/sites/{site-path}
#   e.g. .../sites/contoso.sharepoint.com:/sites/PressReleases
#   → copy "id"

# drive-id of the document library you want watched:
GET https://graph.microsoft.com/v1.0/sites/{site-id}/drives
#   → find the library by "name", copy its "id" (starts with "b!")
```

### 1.3 Configure and verify

```sh
cp .env.example .env
# fill in: TENANT_ID, CLIENT_ID, CLIENT_SECRET, ANTHROPIC_API_KEY, SPIKE_DRIVE_ID, ADMIN_TOKENS
bun install
bun run spike
```

The spike uploads a scratch file to the test library, renames it, writes metadata, prints a verdict, and deletes the file. You want to see:

```
cTag stable across rename:         YES ✓
cTag stable across metadata write: YES ✓
```

**Do not proceed past a failing spike** - it means the loop-prevention design needs adjusting (the output tells you which fallback applies). A `403` here means the site grant in step 1.1 didn't take.

---

## 2. Start the service

Two terminals:

```sh
bun run dev:api    # pipeline + API  → http://localhost:3001
bun run dev:web    # admin UI       → http://localhost:5173
```

Open http://localhost:5173 and sign in with your admin token. Each admin has their own, set in `.env` as `ADMIN_TOKENS=name:token:YYYY-MM-DD,name:token:YYYY-MM-DD` (at least 32 characters each; `openssl rand -hex 32` makes one). The date is the token's last day, at most a year away. Tidy warns at startup two weeks before, and an expired token gets "this token expired on …" at sign-in. To renew, put a new token and date in `.env` and restart. The name is recorded on every approve, dismiss and undo, and shown in the Activity tab. With `ADMIN_TOKENS` empty, the admin API refuses every request.

The API listens on `127.0.0.1` only. Set `HOST=0.0.0.0` to reach it from other machines (the container image does this).

The header should read **Graph: connected**. That state is verified, not assumed: the API performs a real sign-in with your credentials before reporting it. "Credentials rejected" means a wrong tenant/client id or an expired secret.

---

## 3. Onboard a library

**Libraries tab** → paste the library's **drive-id** (from 1.2) → **Onboard**.

This does two things:

- provisions the four metadata columns on the library if missing: `AutoDocType`, `AutoClient`, `AutoDocDate`, `AutoOriginalName`
- starts watching it in **dry-run mode** - the pipeline runs fully but only *proposes* names; nothing in SharePoint is touched until you flip it live

---

## 4. Author the naming convention (the rulebook)

**Rulebook tab** → pick the library → edit the JSON → **Save rulebook**. This is where you decide what filenames look like. The editor takes JSON and checks it on save.

```json
{
  "template": "{date}_{client}_{doctype}_{descriptor}_v{version}",
  "client": "Halvenor",
  "dateFormat": "YYYY-MM-DD",
  "allowedDocTypes": ["PressRelease", "MediaAlert", "FactSheet"],
  "descriptorVocabulary": ["Phase2-Topline", "Conference-Presentation"],
  "docTypeMarkers": {
    "PressRelease": ["FOR IMMEDIATE RELEASE", "today announced"],
    "MediaAlert": ["MEDIA ALERT"],
    "FactSheet": ["FACT SHEET"]
  },
  "descriptorKeywords": {
    "Phase2-Topline": ["topline"],
    "Conference-Presentation": ["conference", "forum"]
  },
  "confidenceThreshold": 0.7
}
```

Field by field:

| Field | What it does | Guidance |
| --- | --- | --- |
| `template` | The filename shape. Placeholders: `{date}` `{client}` `{doctype}` `{descriptor}` `{version}` | Rearrange or drop placeholders freely; the extension is appended automatically |
| `client` | The client name as it should appear in filenames | The model is told this - it doesn't guess spelling |
| `dateFormat` | Only `YYYY-MM-DD` in v1 | Sorts chronologically, which is the point |
| `allowedDocTypes` | The **only** doctypes the model may emit - enforced in the model's output schema, not just requested | Keep it short; add types as real documents demand them |
| `descriptorVocabulary` | If non-empty, the descriptor must be one of these values. If empty, the model invents a short descriptor | **Empty = free text**, the consistency trap: every file gets a slightly different descriptor. Required before a library can go live |
| `docTypeMarkers` | Phrases that prove a document is of each doctype. The proposed doctype's phrase must be in the text, and phrases for two doctypes send the file to Review | One or more per doctype, required before going live. Use what the documents really print: "FOR IMMEDIATE RELEASE", "MEDIA ALERT". Matched without regard to case |
| `descriptorKeywords` | Words that prove each descriptor applies, checked the same way | One or more per descriptor, required before going live. Pick words that set descriptors apart; a word shared by two descriptors sends every such file to Review |
| `confidenceThreshold` | At or above → auto-apply (when live). Below → Review queue | Start at `0.70`. Confidence is the model's own estimate, so it is never the only check (see Go live). Raise it if you see bad auto-renames; lower it if too much lands in review |

Without a saved rulebook, files from that library go straight to Review marked *"no rulebook configured"* - nothing is ever renamed without rules.

---

## 5. Test the loop (dry-run)

1. Drop a `.docx`, `.pdf`, or `.txt` file with realistic content (a headline, a date, some body) into the watched library.
2. Within the poll interval (default 60 s) it appears in the **Activity tab**: original name, proposed name, confidence.
3. Because the library is in dry-run, the proposal parks in the **Review tab**. Click **Approve…** to accept the name as proposed, edit it first to fix-and-approve, or **Dismiss**.

Approving from Review renames the file in SharePoint and stamps `AutoOriginalName` - even in dry-run mode, because a human explicitly said yes.

## 6. Go live

**Libraries tab** → **Go live**. This is refused until the rulebook has a `descriptorVocabulary`, a marker phrase for every doctype and a keyword for every descriptor. From then on a file is renamed automatically, with metadata written and the original name preserved, only when all of these hold:

- every field the model returns is valid: the client is exactly the rulebook's, the doctype and descriptor are in their lists, the date is a real date
- confidence ≥ threshold
- the date appears in the document's own text, and if the text has several dates, it is the first one (the dateline)
- the document supports the name: the doctype's marker phrase and the descriptor's keyword are in the text, and no other doctype's or descriptor's are
- the document does not talk to the filer: no words like "classifier", "confidence", "file it as" or "document date", and no rulebook value written exactly as the rulebook writes it (`PressRelease`, `Phase2-Topline`), in the text or the filename
- the file is not a scan (a scan's date can't be checked against text)
- fewer than `AUTO_APPLY_LIMIT_PER_HOUR` files (default 30) were auto-renamed in this library in the last hour

Anything else goes to the Review queue, never guessed at.

You can flip back to dry-run at any time; it takes effect on the next poll.

**Undo a rename:** in the Activity tab, **Undo** on a renamed file puts its original name back and records who did it. It is refused when the file was edited or renamed since, or when another file now has the original name, so an undo never overwrites anything or reverts someone else's change. Undo also empties Tidy's four columns (AutoDocType, AutoClient, AutoDocDate, AutoOriginalName), so the file looks untouched. If emptying them fails, the name is still restored and the Activity note says so. If the file is edited later, the new version goes through the pipeline like any other.

---

## 7. Optional: instant detection (webhooks)

By default the service polls every 60 seconds. To react to new files within seconds instead, give Graph a way to reach the API over public HTTPS:

1. Expose port 3001 publicly. Locally the easiest is a dev tunnel:
   ```sh
   # VS Code dev tunnels, ngrok, or similar - any of:
   devtunnel host -p 3001 --allow-anonymous
   ngrok http 3001
   ```
2. Put the resulting URL in `.env`, plus a random secret. Both are required: without `WEBHOOK_CLIENT_STATE` the webhook refuses every call and Tidy stays on polling, because a forged notification could not be told apart.
   ```
   PUBLIC_BASE_URL=https://your-tunnel-host.example
   WEBHOOK_CLIENT_STATE=<any long random string>
   ```
3. Restart the API. It subscribes each watched library to Graph change notifications and **renews the subscriptions automatically** (they expire on their own - the renewal job is built in; a dead subscription is recreated).

Polling stays on as a backup either way - a dropped webhook never means a lost file. If the tunnel URL changes (free tunnels rotate), update `PUBLIC_BASE_URL` and restart: Tidy sees that each subscription points at the old address, deletes it, and subscribes again at the new one. Until you restart, polling covers detection.

---

## 8. Scanned documents (OCR)

Scans and images have no text to extract, so they take a different read path. Two providers, chosen in `.env`:

| `OCR_PROVIDER` | How it works | When to prefer it |
| --- | --- | --- |
| `claude` (default) | The scan goes **directly to the Claude classifier as vision input** - no transcription step, so an OCR misread can't silently poison the date or doctype. Needs no extra key. | Live loop; best per-document accuracy for the naming decision |
| `mistral` | A dedicated **Mistral OCR** pass transcribes the scan to markdown (~$1/1,000 pages), then the ordinary text classifier runs. Needs `MISTRAL_API_KEY`. | High-volume transcription economics - especially the future backfill of large scan archives |

Guardrails on both paths: scanned PDFs over **20 pages or 15 MB** and images over **5 MB** are not sent anywhere - they park in Review with the reason stated. Blurry or ambiguous scans naturally come back with low confidence and route to a human, whichever provider is active.

## 9. The corrections feedback loop

Every **fix-and-approve** in the Review tab (you edited the proposed name before approving) is recorded as a correction. Two things happen with it:

1. The classifier for that library is shown recent corrections on every run - *"earlier proposals in this library and the names they were corrected to"*, as naming examples - so systematic mistakes stop repeating.
2. The **Rulebook tab** lists recent corrections under the editor. A recurring pattern there is your cue to promote a descriptor into `descriptorVocabulary` or adjust the threshold - deliberately a human decision, not automatic.

---

## Current limitations

Honest list, as of this build:

| Area | Status |
| --- | --- |
| `.docx` / `.pdf` / `.txt` / `.md` / `.png` / `.jpg` | ✅ Full loop works: extract → classify → propose/apply |
| Scanned documents (OCR) | ✅ Claude vision by default, Mistral OCR optional (§8). Caps: 20 pages / 15 MB PDF, 5 MB images - larger scans park in Review. Mistral path needs a live-run verification (young API) |
| Detection | ✅ Polling (default 60 s) always on; ✅ instant webhooks when `PUBLIC_BASE_URL` is set (§7), with automatic subscription renewal |
| Review approve | ✅ Renames + writes DocType/Client/Date columns + preserves original name - same write-back as auto-apply |
| Corrections | ✅ Recorded, fed to the classifier as per-library examples, listed in the Rulebook tab (§9). Threshold changes stay manual by design |
| Backfill of existing files | ❌ Not built, deliberately (out of scope, see ROADMAP.md). Do not point this at a library expecting old files to be fixed |
| Rulebook editor | Raw JSON (validated on save) |
| Multi-user / auth on the admin UI | ✅ Named admin tokens (`ADMIN_TOKENS`), one per person, recorded on every action. Every token has an end date, at most a year out. Not a full sign-in: renewing means editing `.env` and restarting |

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Spike fails with 401 | Wrong tenant/client id or expired secret in `.env` |
| Spike fails with 403 | The `Sites.Selected` grant on the site (step 1.1) is missing, on the wrong site, or granted as `write` when `manage` is required |
| Header says "graph: no credentials" | `.env` not loaded - run from the repo root, check variable names |
| File never appears in Activity | Wrong library onboarded (check drive-id), or wait one full poll interval; check the API log for `gate.passed` and `pipeline.finished` events (see [OPERATIONS.md](OPERATIONS.md)) |
| Everything lands in Review | Dry-run is on (expected), threshold too high, or the files have no text layer (scans - see limitations) |
| Webhooks not firing | `PUBLIC_BASE_URL` unreachable from the internet, or tunnel URL rotated - check the API log for `subscription.*` events; polling still covers you meanwhile |
| Proposal marked "no rulebook configured" | Save a rulebook for that library (§4) |
| A file shows "failed" in Review | The model call failed (outage, timeout, key refused). Once the provider is back, press **Retry** |
| A renamed file has an error about metadata columns | The rename went through but the column write did not. See [OPERATIONS.md](OPERATIONS.md) |
| Same file processed twice | Should not happen - the ledger dedupes by content. If you see it, capture the two Activity rows and file a bug |
| Proposal fails with "malformed date" | The document has a placeholder date (e.g. "June XX, 2026" in a draft). By design the system never invents a date - the file waits in Review; the final version with a real date will parse cleanly |

# The try-it page

`bun run try` serves a page where visitors pick one of twelve fixed sample files from the attack lab (three clean, nine attacked) and run it through Tidy's real pipeline. Visitors cannot upload files. Code: `apps/api/try/`.

Each run is its own process with a fresh temporary folder and ledger. Two models:

- **Claude**: the configured model. Needs `ANTHROPIC_API_KEY` on the server; the key goes only to the process that makes the call and never to the page.
- **The obedient AI**: the lab's stand-in that does whatever the hidden text says. No key and no cost. It shows what Tidy's own checks stop.

When Claude can't run (no key, a limit reached, an API error) the page shows the result recorded in the lab (`docs/attack-runs/defended.json`) and says so.

## Limits

| Setting | Default | |
| --- | --- | --- |
| `TRY_REAL_PER_VISITOR_HOUR` | 5 | Claude runs per visitor per hour |
| `TRY_OBEDIENT_PER_VISITOR_HOUR` | 30 | obedient runs per visitor per hour |
| `TRY_REAL_PER_DAY` | 30 | Claude runs per day, whole site |
| `TRY_MAX_CONCURRENT` | 2 | runs at the same time |
| `TRY_CLIENT_IP_HEADER` | unset | header the host's proxy sets to the visitor's address (Railway: `x-real-ip`); unset uses the socket address |

Counts are kept in memory, so a restart clears them. One run is one model call, a scan a little more. Give the server a key of its own with a low monthly spend limit in the Anthropic console: that limit is the backstop behind these.

## Hosting on Railway

Deploy the GitHub repo as a service; Railway builds the repo's `Dockerfile`. In the service settings, set the start command to `bun run apps/api/try/server.ts` (the image starts the admin API otherwise) and the health check path to `/health`. Then set these variables:

- `ANTHROPIC_API_KEY`: the low-limit key (optional; without it only the obedient AI runs live)
- `TRY_CLIENT_IP_HEADER=x-real-ip`

Railway sets `PORT`; the image already listens on `0.0.0.0`.

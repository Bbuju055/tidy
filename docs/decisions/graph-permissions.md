# Decision: Graph permissions for SharePoint

**Decision:** Tidy uses the application permission `Sites.Selected`. Each site is granted the `manage` role only while a library is being onboarded, then lowered to `write`.

## What Tidy does on a site, and what each step needs

| Step | When | Graph call | Role needed |
| --- | --- | --- | --- |
| Read changes, download files | every poll | `/drives/{id}/root/delta`, `/items/{id}/content` | `read` |
| Rename a file | auto-apply, approve, undo | `PATCH /drives/{id}/items/{id}` | `write` |
| Write DocType, Client, DocDate, OriginalName | auto-apply, approve | `PATCH .../listItem/fields` | `write` |
| Subscribe to change notifications | webhooks on | `POST /subscriptions` on the drive | `read` |
| Create the four metadata columns | onboarding only | `POST /sites/{id}/lists/{id}/columns` | `manage` |

Only column creation needs more than `write`. Microsoft describes `manage` as `write` plus list management and designer rights, which is what adding columns to a library is. It runs once per library, from `POST /api/libraries` (`ensureMetadataColumns` in `apps/api/src/graph.ts`). Nothing else in Tidy calls it.

## Why not keep `manage`

With `manage`, a stolen client secret can change the library itself (add, change or delete columns and list settings) on every granted site. With `write`, the same secret can still rename and edit files there, but cannot reshape the libraries. Tidy needs no more than that day to day, so `manage` is held only for the minutes onboarding takes.

## Why not `fullcontrol` or `Sites.ReadWrite.All`

`fullcontrol` adds changing who has access to the site. `Sites.ReadWrite.All` reaches every site in the tenant. Tidy needs neither.

## Procedure

Run these as a SharePoint admin, for example in Graph Explorer with `Sites.FullControl.All` consented.

1. Grant `manage` on the site, as in [ADMIN-MANUAL.md](../ADMIN-MANUAL.md) §1.1. Keep the `id` the response returns: it is the permission id.
2. Onboard the library in the admin UI. The result lists the columns it created.
3. Lower the role to `write`:

   ```
   PATCH https://graph.microsoft.com/v1.0/sites/{site-id}/permissions/{permission-id}
   { "roles": ["write"] }
   ```

   If you lost the id, `GET /sites/{site-id}/permissions` lists it.
4. Run `bun run spike` against that library. It renames a file and writes metadata, so it confirms `write` is enough.

Onboarding another library on the same site means raising the role to `manage` again for that step.

## Status

Tested against a live tenant, including running with `write` only after onboarding. Step 4 is how to repeat the check.

Sources: [Sites.Selected overview](https://learn.microsoft.com/graph/permissions-selected-overview), [roles for Sites.Selected (Microsoft 365 dev blog)](https://devblogs.microsoft.com/microsoft365dev/sharepoint-now-supports-delegated-sites-selected-authentication/).

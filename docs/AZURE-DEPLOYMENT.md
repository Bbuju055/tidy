# Azure deployment manual

How to run Tidy in Azure instead of on a laptop. Written for whoever operates your Azure subscription; every step is a copy-pasteable command. Deploying also solves the webhook problem for good: the app gets a permanent public HTTPS address, so detection is instant instead of polled.

> **Honesty box - the state of this manual**
>
> The Dockerfile, static UI serving, and `DATA_DIR` support in this repo were built for this deployment shape, and the container runs locally. The Azure commands below follow the standard Container Apps pattern but have not yet been executed against a real subscription. Treat the first deployment as a working session, not a checklist sprint, and fix this note afterwards.

## What gets deployed

One container, one database file, one URL:

| Piece | Where it lives |
| --- | --- |
| API + pipeline + poller | Azure Container Apps (one always-on replica) |
| Admin UI | Built to static files at image build time; served by the same container |
| Ledger (SQLite) | Azure Files share mounted at `/data`, survives restarts and redeploys |
| Secrets | Container Apps secrets (client secret, Anthropic key, webhook state) |
| Images | Azure Container Registry, built in the cloud with `az acr build` (no local Docker) |

Why Container Apps and not the alternatives: Azure Functions fits event handlers, not a long-running poller with a Bun runtime. App Service works but Container Apps is cheaper at this size, and its built-in Entra authentication matters below. Re-evaluate only if requirements change.

**The single-replica rule.** SQLite means exactly one replica (`--min-replicas 1 --max-replicas 1`). That is plenty for this workload. If you ever need more than one, the ledger moves to Azure SQL or Postgres first; that is a code change, not a config flag.

## Prerequisites

- [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) logged in: `az login`
- The Entra app registration from the [admin manual](./ADMIN-MANUAL.md) §1 (tenant id, client id, client secret), with `Sites.Selected` granted on the target sites
- Your Anthropic API key

## 1. Set your names once

```sh
RG=rg-tidy
LOC=eastus2                 # pick your region
ACR=tidyacr         # must be globally unique, lowercase
STG=tidystg         # must be globally unique, lowercase
APP=tidy
ENV_NAME=tidy-env
```

## 2. Resource group, registry, image

```sh
az group create -n $RG -l $LOC
az acr create -n $ACR -g $RG --sku Basic

# Build the image in Azure straight from the repo (run from the repo root):
az acr build -r $ACR -t tidy:latest .
```

## 3. Persistent storage for the ledger

```sh
az storage account create -n $STG -g $RG -l $LOC --sku Standard_LRS
az storage share-rm create --storage-account $STG -g $RG -n ledger --quota 5
STG_KEY=$(az storage account keys list -n $STG -g $RG --query "[0].value" -o tsv)
```

## 4. Container Apps environment with the share attached

```sh
az containerapp env create -n $ENV_NAME -g $RG -l $LOC

az containerapp env storage set -n $ENV_NAME -g $RG \
  --storage-name ledger \
  --azure-file-account-name $STG \
  --azure-file-account-key "$STG_KEY" \
  --azure-file-share-name ledger \
  --access-mode ReadWrite
```

## 5. Deploy the app

Fill in the four secret values before running:

```sh
az containerapp create -n $APP -g $RG \
  --environment $ENV_NAME \
  --registry-server $ACR.azurecr.io --registry-identity system \
  --image $ACR.azurecr.io/tidy:latest \
  --target-port 3001 --ingress external \
  --min-replicas 1 --max-replicas 1 \
  --secrets \
    graph-client-secret='<CLIENT_SECRET>' \
    anthropic-key='<ANTHROPIC_API_KEY>' \
    webhook-state='<LONG_RANDOM_STRING>' \
    admin-tokens='<name:token:YYYY-MM-DD,name:token:YYYY-MM-DD>' \
  --env-vars \
    TENANT_ID='<TENANT_ID>' \
    CLIENT_ID='<CLIENT_ID>' \
    CLIENT_SECRET=secretref:graph-client-secret \
    ANTHROPIC_API_KEY=secretref:anthropic-key \
    WEBHOOK_CLIENT_STATE=secretref:webhook-state \
    ADMIN_TOKENS=secretref:admin-tokens \
    DATA_DIR=/data \
    POLL_INTERVAL_SECONDS=300
```

Mount the share (a volume needs one follow-up command pair):

```sh
az containerapp show -n $APP -g $RG -o yaml > app.yaml
# In app.yaml, under template:, add:
#   volumes:
#   - name: ledger
#     storageName: ledger
#     storageType: AzureFile
#     mountOptions: uid=1000,gid=1000
# and under the container entry, add:
#     volumeMounts:
#     - volumeName: ledger
#       mountPath: /data
az containerapp update -n $APP -g $RG --yaml app.yaml
```

The image runs as the unprivileged `bun` user (uid 1000), not root, so the share is mounted with that owner; without `mountOptions` the ledger can't be written.

## 6. Turn on webhooks (the permanent public URL)

```sh
FQDN=$(az containerapp show -n $APP -g $RG --query properties.configuration.ingress.fqdn -o tsv)
az containerapp update -n $APP -g $RG --set-env-vars PUBLIC_BASE_URL="https://$FQDN"
```

On restart the app subscribes every watched library to Graph change notifications and renews the subscriptions itself. Polling stays on as backup; with webhooks active the 300 second interval set above is fine (it is a safety net, not the primary detector).

## 7. Protect the admin UI (do not skip this)

**The admin UI's own sign-in is a named token per admin** (`ADMIN_TOKENS`). On a public URL, put Entra sign-in in front of it as well, so the page is not reachable at all without a Microsoft account. Container Apps built-in authentication does this:

1. In the Entra app registration, add a Web redirect URI: `https://<FQDN>/.auth/login/aad/callback`, and create (or reuse) a client secret for auth.
2. Enable built-in auth:

```sh
az containerapp auth microsoft update -n $APP -g $RG \
  --client-id '<CLIENT_ID>' \
  --client-secret '<CLIENT_SECRET>' \
  --tenant-id '<TENANT_ID>'

az containerapp auth update -n $APP -g $RG \
  --unauthenticated-client-action RedirectToLoginPage \
  --excluded-paths "/api/graph/webhook"
```

The exclusion matters: Microsoft Graph will not sign in to deliver notifications, so the webhook path must stay open. It has its own guard: the `WEBHOOK_CLIENT_STATE` secret is echoed in every notification and forged calls are dropped, and without that secret the path refuses every call.

Result: your team hits the URL, signs in with their normal Microsoft account, and sees Tidy. Graph delivers doorbells unauthenticated to the one excluded path.

## 8. Ship an update

```sh
az acr build -r $ACR -t tidy:latest .
az containerapp update -n $APP -g $RG --image $ACR.azurecr.io/tidy:latest
```

## Operations

| Task | How |
| --- | --- |
| Live logs | `az containerapp logs show -n $APP -g $RG --follow` |
| What is it doing | Look for `[poller]`, `[subs]`, and `[api]` lines |
| Back up the ledger | Azure Files share snapshots on `ledger` (Portal or CLI); the whole database is one file |
| Costs | Single small replica: roughly tens of dollars a month for Container Apps + pennies for storage/registry. Claude usage is the variable cost; set a budget alert on the subscription |
| Roll back | `az containerapp revision list` then `az containerapp revision activate` |

## Known limits of this shape

- **One replica, by design** (SQLite). Scaling out requires the database migration first.
- **Ledger loss is annoying, not fatal**: files already renamed are recognized by the own-app-edit filter even with an empty ledger, so the loop stays closed; you lose history, not safety.
- **Region**: pick the region where your data should live; document contents transit Anthropic (and Mistral if enabled) regardless, which is a data-processing conversation to have before go-live, per the security posture item in the [roadmap](../ROADMAP.md).

# Free hosting for a NABH team review

Run the React frontend, Express API, PostgreSQL 16 and evidence storage on the
host. The link will then work with the developer's laptop switched off. This
guide covers the full platform and its existing user accounts. Use synthetic
aggregate values for review and keep patient information out of the workspace.

## Choose a host

| Option | Setup | Limits to check before starting |
| --- | --- | --- |
| [Oracle Cloud Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) | Run the production Compose stack on an eligible Linux VM with persistent disk. This option fits the existing storage driver. | Choose Always Free resources in the home region. Capacity varies and Oracle may reclaim idle instances. Check disk, traffic, backup and address allowances. |
| [Railway Free](https://docs.railway.com/pricing/free-plan) | Use the repository root as the build context, `backend/Dockerfile` for the combined app and a private PostgreSQL service. Generate a [Railway HTTPS domain](https://docs.railway.com/networking/public-networking). | Services sleep and stop when monthly credits run out. Confirm the Free plan after the trial. The single volume may be needed by Postgres. The app also needs persistent evidence storage. |

For the complete review, prefer the VM. Railway requires a separate persistent
upload path if Postgres uses the available volume. A bucket needs a production
S3 client wired into the backend. Setting `FILE_STORAGE_DRIVER=s3` alone is
insufficient. Keep uploads on persistent disk until that integration is tested.
Check the provider's current limits and avoid billable upgrades. A hostname
or additional storage can cost extra. Neither free plan guarantees uptime.

## Prepare the VM

1. Install Docker Engine and Compose V2. Use a clean checkout of the reviewed
   revision. Keep private JSON, uploads, database exports, certificates and
   populated environment files outside the build context.
2. Point an approved hostname at the VM. Allow public web traffic on ports
   80 and 443, restrict administrative access and keep PostgreSQL private.
   Install a trusted certificate chain and key as `tls.crt` and `tls.key` in
   the protected directory referenced by `TLS_CERT_DIR`. Arrange renewal.
3. Copy [the production environment template](../../.env.production.example)
   to a private file outside the checkout, readable only by the operator.
   Set `ENV_FILE` to its absolute path. Set `PRODUCTION_DOMAIN` to the hostname,
   `CORS_ORIGINS` to its exact HTTPS origin and `FRONTEND_API_URL` to `/api/v1`.
   Use separate random access and refresh secrets, secure cookies, enabled
   rate limits and the exact trusted proxy hop count. Disable API docs and
   prototype routes. Keep the same Compose project name across upgrades.
4. Verify the **target database** and take a restorable backup before upgrading.
   The Compose file constructs the database URL from the Postgres variables.
   Run migrations separately with a privileged migration role. The template
   also uses those credentials for the API by default. For a hosted review,
   supply a private Compose override for `backend.environment.DATABASE_URL`
   using a dedicated runtime login with the `genbioca_app` grants. Keep that
   override outside the checkout and set `RUNTIME_OVERRIDE` to its absolute path.
   Superusers bypass row-level security. Verify tenant context for that login
   before opening access. Never share a fixed tenant setting across companies.

Use this override with `RUNTIME_DATABASE_URL` supplied privately through the
environment file. Provision the runtime role after migration and before
starting the API. The role needs access to the Prisma migration history for
the startup check. See [the row security migration](../../backend/prisma/migrations/20260811990000_row_level_security/migration.sql)
and [tenant context helper](../../backend/src/common/security/tenant-context.ts).
The helper alone does not set context for every query. For a dedicated
single-company review, scope the runtime role to that company's UUID in
that database. Test sign-in and monthly reads and writes as that role.

```yaml
services:
  backend:
    environment:
      DATABASE_URL: ${RUNTIME_DATABASE_URL:?Set RUNTIME_DATABASE_URL}
```

Run these commands on the VM from the repository root after deployment approval.
Run them in a clean shell so unrelated exported variables cannot override the
private file. The configuration check avoids printing resolved secrets.

```sh
review_compose() {
  docker compose --env-file "${ENV_FILE:?Set ENV_FILE}" \
    -f docker-compose.production.yml -f "${RUNTIME_OVERRIDE:?Set RUNTIME_OVERRIDE}" "$@"
}
review_compose --profile tools config --quiet
review_compose --profile tools build migrate backend frontend
review_compose up -d postgres
review_compose --profile tools run --rm migrate
```

Stop on migration errors. On upgrades, stop writes before migrating and retain
the existing database and evidence volumes. Use [operations](operations.md)
for account provisioning, backups and recovery. Never reset a populated schema
or delete its volumes to fix a startup error.

## Configure the catalogue once

Skip the import if restoring a database that already contains the catalogue.
For a fresh installation, follow [operational account initialization](operations.md#operational-account-initialization)
to create the company and a `CLIENT_COMPANY_ADMINISTRATOR`. Use the approved
operator environment and a protected password file. Provision each team member
separately. Do not run development seeds on the host.

The importer requires one active company in a single-company database with
no existing frameworks or KPI definitions. It accepts private normalized JSON
with 74 detailed rows across 18 departments and a separately numbered 65-item
index. See [the importer](../../backend/scripts/import-nabh.ts) for the schema.
Keep this file outside Git and provide it only to the one-time import process.

With the environment from the previous section, set `CATALOGUE_JSON` to the
absolute path of the reviewed file, readable by the container's node user.
Use the same company and administrator codes used for initialization.

```sh
review_compose --profile tools run --rm \
  --volume "${CATALOGUE_JSON:?Set CATALOGUE_JSON}:/tmp/catalogue.json:ro" \
  migrate node dist/scripts/import-nabh.js /tmp/catalogue.json \
  "${CLIENT_COMPANY_CODE:?Set CLIENT_COMPANY_CODE}" "${CLIENT_USER_CODE:?Set CLIENT_USER_CODE}"
```

Confirm the imported counts. Original CQI references and formulas require
Edition 6 review before use for compliance reporting. The monthly collection
is separate from the approved-target actuals workflow.

## Start and check access

Set `PORTAL_HOST` to the same hostname as `PRODUCTION_DOMAIN`. Wait for the
proxy to start before testing readiness.

```sh
review_compose up -d backend frontend proxy
review_compose ps
curl --fail --silent --show-error --retry 5 --retry-connrefused \
  "https://${PORTAL_HOST:?Set PORTAL_HOST}/api/v1/ready"
```

Check that the readiness endpoint succeeds and an anonymous request to `/api/v1/kpi-monthly`
is rejected. Stop rollout if users cannot see their own company or can see
another company's entries. Check the runtime role and tenant context before
changing permissions.

In a disposable review workspace, sign in on desktop and mobile. Verify that
a disabled framework stays inactive after a reload and blocks monthly entry.
With the framework enabled, save a numerator of 2 and denominator of 8 on a
percentage indicator. Reopen that month on the second device and confirm 25%.
Verify an uploaded test file survives a restart. Restore the intended company
scope and verify database and evidence backups before sharing the login URL.

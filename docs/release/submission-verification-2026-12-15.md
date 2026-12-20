# Submission verification — 15 December 2026

Isolated check of `riracreate/genbioca_compliance_platform` for source handoff.
Baseline: `8263dfa9b2b65c9a335b36059344f98435c53df1` (`8263dfa` on `main`).
Branch: `cursor/submission-verification-8f8a`.
No merge, deployment, external submission, or contact was made.
Synthetic data only. No private workbook, staff record, credential, or database dump is in this commit.

This note records what ran, what failed once and then passed on a clean rerun, what could not be executed here, and which integrations are not live. It does not replace a human all-feature sign-off or a production approval.

## Environment

Docker was not available, so PostgreSQL 16.16 ran as two local clusters instead of Compose:

| Role | Address | Database |
| --- | --- | --- |
| Development walkthrough | `127.0.0.1:5432` | `genbioca_compliance` |
| Disposable integration and real-stack tests | `127.0.0.1:5433` | `genbioca_delivery_test` |

`npm run setup:local` created matching root and `backend/.env` files with generated secrets. Those files stay untracked. The sample company was loaded with `npm run seed:sample --prefix backend` into `SAMPLE-CO` (GenBioCa Operations). Personas are the fictional `.test` accounts in `backend/prisma/sample-seed-data.ts`. The seed password was supplied only in the ignored environment file.

The RLS migration `20260811990000_row_level_security` creates the `genbioca_app` role. The first apply failed with `42501` (`permission denied to create role`) because the local login was not a superuser. The official Postgres image makes `POSTGRES_USER` a superuser, which is the documented Compose path. The local role was granted superuser, the failed migration was marked rolled back, and all 25 migrations then applied. No migration SQL was edited. A superuser connection bypasses row-level security, including `FORCE ROW LEVEL SECURITY`, which the migration already states. The walkthrough used that connection. The disposable-database suite includes `tests/rls-tenant-isolation.test.ts`, and that file passed.

## Documented checks

| Check | Result |
| --- | --- |
| `npm run test:setup` | 5 passed |
| `npm run prisma:validate` and `prisma:generate` | Passed, Prisma 6.19.3 |
| Migrations on the empty development database | 25 applied after the privilege correction above |
| `npm run verify:static` | Passed: backend and frontend typecheck, lint, and build; router, boundary, live-route, and production-API guards |
| Frontend production build | Passed in 3.87s. The JS chunk is 2,065.33 kB minified (407.41 kB gzip). The chunk-size warning remains and was not treated as a failure |
| `npm run test:unit --prefix backend` | 378 passed, 28 files, after the frontend build. An earlier run failed `tests/frontend-serving.test.ts` because `frontend/dist/index.html` did not exist yet. The README requires that build before the delivery tests. The same file passed once the build existed and the test ran from `backend/` |
| `npm run test:integration --prefix backend` | First run: 43 files passed; `tests/evidence-file-api.test.ts` failed one assertion (see below). Clean full rerun: 44 files, 402 passed, 0 failed, 252.5s |
| `npm run verify:catalogue -- DATABASE_URL` | Passed on the development database without resetting it: 55 models, 33 enums, 25 migration checksums; 224 migration-named indexes (280 in the catalogue), 318 migration-named constraints (322 in the catalogue), 53 triggers, 31 functions |
| `npm run test:e2e --prefix frontend` | 632 passed, 6 skipped, 638 collected, one Chromium worker, 14.1 minutes. These tests intercept API responses |
| `npm run test:e2e:real-stack --prefix frontend` | 2 passed in 8.4s on ports 8010 and 5174, with no API interception. Coverage is dashboard totals plus department persistence and company isolation, and refusal to close a gap that has no approved evidence |

### Integration flake that did not survive a rerun

`enforces download permissions and streams attachment` expected at least one `EVIDENCE_FILE_DOWNLOADED` audit row. The download itself returned the file. The audit write is scheduled on the response `finish` event, and the test waits 300ms. The failure happened while the frontend build and the walkthrough servers were also running. The following full rerun, including that file, passed all 402 tests. No application or test code was changed to clear it. `tests/checkpoints-api.test.ts`, which had a similar unexplained failure in the October note, passed on the first run here.

## Real-app walkthrough

The Vite app at `http://127.0.0.1:5173` and the API at `http://127.0.0.1:8000` were used against the development database. No request interception.

| Step | What happened |
| --- | --- |
| Import | Action Items CSV, two synthetic rows. Preview: 2 source rows, 1 valid, 1 invalid |
| Validation | The invalid row used the due date `not-a-date`. The preview reported `25_Action_Items` row 7: due date is not a recognised date, before any commit |
| Commit | `PARTIAL`: 1 created, 0 updated, 0 skipped, 1 invalid. Four separate valid synthetic rows were committed across repeated runs (`ACT-WALK-001`, `101`, `201`, `301`). The Operational Registers report then showed Action Items = 4 |
| Target approval | Aarav Deshmukh (`aarav.deshmukh@example.test`, Company Administrator) created and submitted `TGT-SMP-KPI-001-2027-Q1` for SMP-KPI-001. The UI told him he could not decide his own target. Ananya Verma (`ananya.verma@example.test`, Reviewer/Approver) approved it |
| Actual submission | Aarav submitted actual `ACT-011` for 2027-Q1 with value 70 against target 85. The page showed RAG RED, variance -15, and automatic risk `RSK-007` (MAJOR). Status was `PENDING_APPROVAL` |
| Actual approval | Ananya approved `ACT-011`. The stored row is `APPROVED`, RAG RED, actual 70, target snapshot 85, and risk `RSK-007` is still `OPEN` |
| Evidence | Aarav created `EVD-001`, title "Synthetic walkthrough evidence", uploaded a local text file, and submitted it. The detail page showed Pending review in both overview and lifecycle. Ananya approved it. The detail page then showed `APPROVED` |
| Reporting | Operational Registers rendered 6 registers and 79 records, including Action Items = 4. Evidence status rendered 13 records, 6 approved, and listed `EVD-001` as `APPROVED` with file held `Yes`. The evidence-status CSV download contained that title |

A `POST /api/v1/auth/refresh` returned 401 after sign-out. The next sign-in succeeded. That refresh failure was not treated as a product defect.

Repeated scripted sign-ins during the walkthrough used `RATE_LIMIT_DISABLED=true` in the ignored local environment only. That flag is rejected when `NODE_ENV=production` and is not a source change.

## Integrations that are not live

Read from the running API as the synthetic administrator, and from the operating-boundary notes in the README:

| Integration | Observed state |
| --- | --- |
| GenRAC | `GET /api/v1/integrations/genrac/status` returned `liveAccess: false`, `status: NOT_CONFIGURED`, `csvFile: false`, `rest: false`, `postgresReadonly: false`, and no secret reference names. The message states that live REST/database sync is unavailable |
| Evidence storage | `FILE_STORAGE_DRIVER=local`. No S3 endpoint or bucket was configured. Malware scanning was not exercised |
| Email | Password recovery remains administrator-managed. Scheduled report delivery and email subscriptions are not implemented |
| MFA, SSO, right-to-erasure, free-form roles | Not implemented. Permission profiles stay the five fixed profiles |

An unconfigured service was not presented as connected.

## Dependency audit

No package was upgraded. Counts from `npm audit` on 15 December 2026:

| Audit | Critical | High | Moderate | Total |
| --- | ---: | ---: | ---: | ---: |
| Backend production (`npm audit --omit=dev`) | 0 | 6 | 2 | 8 |
| Backend, including development dependencies | 1 | 7 | 11 | 19 |
| Frontend, including development dependencies | 1 | 2 | 8 | 11 |

Backend production highs include the existing Prisma / `@prisma/config` / `deepmerge-ts` / `effect` chain, plus `body-parser` and `zod`. Frontend highs include `react-router` and `vite`; the critical finding is `cross-spawn` (a Windows-oriented advisory in the tooling chain). The October note recorded 3 high findings in the Prisma chain. The advisory set is larger now. [security-review.md](security-review.md) and [prisma-upgrade-plan.md](prisma-upgrade-plan.md) still apply. A passing build is not security-release approval, and this check does not authorise the Prisma major upgrade.

## What this environment could not verify

- Gitleaks. The CI job runs `ghcr.io/gitleaks/gitleaks:v8.30.1`, and Docker was not available.
- Semgrep. The CI image `semgrep/semgrep` was not run.
- Rendered nginx configuration (`nginx -t`), which the October note ran in a container.
- Custom-format backup and restore, and production backup retention or point-in-time recovery.
- Remote GitHub Actions. The workflow in `.github/workflows/ci.yml` is expected to run on the draft pull request; its result is not claimed here.
- A human walk through every module. The scripted path above covers import, validation, maker-checker approval, evidence, and reporting. It does not sign off policies, controls, checkpoints, CAPA closure, user administration, or every report.
- Hosting, TLS, monitoring, repository protection, and a real malware scanner or S3 provider.

## Handoff

1. Review this note and the draft pull request. Do not merge it as a production approval.
2. Keep `.env`, `backend/.env`, `uploads/`, database volumes, and backups out of the source archive. `npm run package:delivery -- /absolute/new-output-folder` exports tracked source only, writes `SOURCE-SHA256.txt`, and zips the folder. Run it from a clean checkout. Scan the zip before sending it.
3. Recipients generate their own secrets with `npm run setup:local` or from `.env.example`. They choose a `SAMPLE_SEED_PASSWORD` at seed time. Do not reuse a verification password, and do not run `seed:sample` or `seed:uat:genbioca` against an operational database. Historical text in `docs/handover/START-HERE.md` still shows an old sample seed password. Treat that value as retired. Test files also contain fixture passwords for disposable accounts; those are not operational credentials, and the package script does not strip them.
4. Apply migrations with a role that can create `genbioca_app`, then decide separately whether the application connects as that non-superuser role. Until that switch, row-level security is installed and not enforced for a superuser connection.
5. Private workbooks, evidence bytes, and database backups move through an approved channel. This source package cannot recreate them.
6. GenRAC, S3, email, MFA, and SSO stay unavailable until an operator configures and validates them. The product should keep showing them as unavailable.
7. Discard the local PostgreSQL clusters used for this check. They hold only synthetic rows.

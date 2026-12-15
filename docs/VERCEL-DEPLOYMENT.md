# Forma Class API — Vercel migration

Status: isolated staging preparation only. Do not point the live frontend at
this branch, import production credentials, or use real student data.

Vercel supports a native Fastify entrypoint at `src/index.ts`. The existing
VPS entrypoints remain `src/bootstrap/api.ts` and `src/bootstrap/worker.ts`.
This PR also reuses the API database pool for queue operations and applies
database pool/TLS configuration consistently when a queue creates its own pool.

## Isolated staging

Import Backend-Lembar as a new Vercel project and deploy this feature branch.
Use Node 22 and the pinned pnpm version. The following variables apply to a
disposable staging database, NOT the existing production database:

| Key | Setting |
| --- | --- |
| VERCEL_BACKEND_STAGING | true |
| APP_ENV | staging |
| DATABASE_URL | Separate, reachable, TLS-enabled Postgres connection URL |
| DATABASE_REQUIRED | true |
| DATABASE_SSL_MODE | require |
| DATABASE_POOL_MAX | 3 initially; size according to pooler |
| JWT_SECRET | Fresh strong staging secret, at least 32 characters |
| PUBLIC_APP_URL | HTTPS staging frontend URL |
| AUTH_ALLOWED_ORIGINS | Exact staging frontend origin |
| CORS_ALLOWED_ORIGINS | Exact staging frontend origin |
| STORAGE_DRIVER | memory (disposable, not production-capable) |
| SOURCE_UPLOAD_MAX_BYTES | 4000000 |
| AI_DRIVER | Choose a staging provider; use mock only for smoke |
| PDF_RENDERER | stub only for staging unless real renderer is validated |

Apply existing reviewed database migrations to the isolated database once;
never run migrations automatically for every function invocation.
Do not expose secrets as NEXT_PUBLIC_* variables or store them in Git.

## Production cutover blockers

1. Replace both in-memory and local-file storage, including the print artifact
   path, with a private durable object-storage driver. Migrate existing
   source files and verify checksums. Use authenticated, tenant-scoped access.
2. Implement direct-to-storage uploads for large PDFs. The default Vercel
   function request cap is 4.5 MB; the 20 MiB public beta still does not
   preserve the application's current 50 MiB upload capability. The frontend
   BFF must not relay large file bytes through Vercel functions.
3. Keep a long-running worker on the VPS, using the same Postgres and durable
   storage, or replace it with a supported durable task runtime. The current
   worker uses continuous polling, leases and heartbeats.
4. Verify PDF generation and download (including payload size limits), live
   AI generation, credentials, quota, payment webhooks, OAuth callback, share
   links, answer autosave and submissions. Test after instance replacement.
5. Verify pooled database access, query performance, private network access,
   rate limits and backups. Never silently fall back to memory in production.
6. Remove the staging-only guard only after the above items pass. Set the live
   frontend BACKEND_API_BASE_URL to the new verified endpoint; keep the old
   endpoint available during rollout. Do not alter JWT signing keys or
   production share origins inadvertently.

References:
- https://vercel.com/docs/frameworks/backend/fastify
- https://vercel.com/docs/functions/limitations
- https://vercel.com/docs/vercel-blob/private-storage
- https://vercel.com/docs/vercel-blob/client-upload
- https://vercel.com/kb/guide/connection-pooling-with-functions

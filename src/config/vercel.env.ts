import { parseDatabaseEnv } from './database.env.js';
import { parseUploadsEnv } from './uploads.env.js';

/**
 * This branch supports an isolated API smoke environment only.
 * Production is intentionally blocked until durable private storage, direct
 * uploads and a compatible queue worker are implemented and migrated.
 */
export function assertVercelStagingEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (env.VERCEL !== '1') return;

  if (
    env.VERCEL_BACKEND_STAGING !== 'true' ||
    !['preview', 'staging'].includes(env.APP_ENV ?? '')
  ) {
    throw new Error('Vercel API requires explicit isolated staging configuration');
  }

  const db = parseDatabaseEnv(env);
  if (!db.required || !db.url || db.sslMode !== 'require') {
    throw new Error('Vercel API requires a staging PostgreSQL URL and required TLS database');
  }
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32 || env.JWT_SECRET === 'dev-secret-change-in-production') {
    throw new Error('Vercel API requires a separate strong staging JWT_SECRET');
  }
  if (!env.PUBLIC_APP_URL?.startsWith('https://')) {
    throw new Error('Vercel API requires an HTTPS PUBLIC_APP_URL');
  }
  if (env.STORAGE_DRIVER !== 'memory') {
    throw new Error('Vercel staging supports disposable memory storage only');
  }
  if (parseUploadsEnv(env).maxBytes > 4_000_000) {
    throw new Error('Vercel staging request upload limit must not exceed 4000000 bytes');
  }
}

import { parseDatabaseEnv } from './database.env.js';

export function isHostedRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.NODE_ENV === 'production' ||
    ['production', 'staging', 'preview'].includes(env.APP_ENV ?? '') ||
    env.VERCEL === '1'
  );
}

function assertSigningSecret(value: string | undefined, label: string): void {
  if (
    !value ||
    value.trim() !== value ||
    value.length < 32 ||
    /^(?:dev-secret|change.?me|example|placeholder|password|secret)/i.test(value) ||
    new Set(value).size < 8
  ) {
    throw new Error(`Hosted API requires a strong ${label}; configure it in the secret store`);
  }
}

/** Fail closed rather than booting hosted services with development credentials. */
export function assertHostedSecurity(env: NodeJS.ProcessEnv = process.env): void {
  if (!isHostedRuntime(env)) return;
  assertSigningSecret(env.JWT_SECRET, 'JWT_SECRET');
  if (env.JWT_SECRET_LEGACY) assertSigningSecret(env.JWT_SECRET_LEGACY, 'JWT_SECRET_LEGACY');

  const database = parseDatabaseEnv(env);
  if (!database.url) throw new Error('Hosted API requires DATABASE_URL');
  if (env.VERCEL === '1' && database.sslMode !== 'require') {
    throw new Error('Vercel API requires database TLS');
  }
  if (env.TURNSTILE_ENFORCED === 'true' && !env.TURNSTILE_SECRET_KEY?.trim()) {
    throw new Error('Turnstile enforcement requires a configured secret');
  }
}

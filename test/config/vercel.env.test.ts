import { describe, expect, it } from 'vitest';
import { assertVercelStagingEnv } from '../../src/config/vercel.env.js';

const staging: NodeJS.ProcessEnv = {
  VERCEL: '1',
  VERCEL_BACKEND_STAGING: 'true',
  APP_ENV: 'staging',
  DATABASE_REQUIRED: 'true',
  DATABASE_URL: 'postgresql://example:example@db.example.test/staging',
  DATABASE_SSL_MODE: 'require',
  JWT_SECRET: 'test-only-secret-with-32-characters',
  PUBLIC_APP_URL: 'https://preview.example.test',
  STORAGE_DRIVER: 'memory',
  SOURCE_UPLOAD_MAX_BYTES: '4000000',
};

describe('Vercel isolated staging guard', () => {
  it('leaves non-Vercel deployments unchanged', () => {
    expect(() => assertVercelStagingEnv({})).not.toThrow();
  });

  it('permits a configured disposable staging environment', () => {
    expect(() => assertVercelStagingEnv(staging)).not.toThrow();
  });

  it('blocks production and missing database configuration', () => {
    expect(() => assertVercelStagingEnv({ ...staging, APP_ENV: 'production' })).toThrow();
    expect(() => assertVercelStagingEnv({ ...staging, DATABASE_URL: '' })).toThrow();
  });

  it('rejects weak secrets and oversize request limits', () => {
    expect(() => assertVercelStagingEnv({ ...staging, JWT_SECRET: 'short' })).toThrow();
    expect(() =>
      assertVercelStagingEnv({ ...staging, SOURCE_UPLOAD_MAX_BYTES: '50000000' }),
    ).toThrow();
  });
});

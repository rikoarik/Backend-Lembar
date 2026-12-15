import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import {
  createStorageAdapter,
  resolveStorageDriver,
} from '../../../src/infrastructure/storage/createStorageAdapter.js';
it('shares development uploads between independent API and worker adapters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forma-upload-'));
  try {
    const env = { NODE_ENV: 'development', STORAGE_LOCAL_ROOT: root };
    const api = createStorageAdapter({}, env);
    const worker = createStorageAdapter({}, env);
    const body = Buffer.from('%PDF-1.4\n%%EOF');
    await api.putObject({ key: 'source/qa.pdf', body });
    expect((await worker.getObject('source/qa.pdf')).body).toEqual(body);
    expect(resolveStorageDriver({ ...env, STORAGE_DRIVER: 'memory' })).toBe('memory');
    expect(resolveStorageDriver({ NODE_ENV: 'test' })).toBe('memory');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

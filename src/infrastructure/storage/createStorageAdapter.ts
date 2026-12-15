import { homedir } from 'node:os';
import { join } from 'node:path';
import { InMemoryAdapter } from './InMemoryAdapter.js';
import { LocalFilesystemAdapter } from './LocalFilesystemAdapter.js';
import type { StorageAdapter } from './StorageAdapter.js';

export type StorageDriver = 'local' | 'memory';

export interface CreateStorageAdapterOptions {
  driver?: StorageDriver;
  rootDir?: string;
  signingSecret?: string;
}

export function resolveStorageDriver(env: NodeJS.ProcessEnv = process.env): StorageDriver {
  const defaultDriver = env['NODE_ENV'] === 'development' ? 'local' : 'memory';
  const raw = (env['STORAGE_DRIVER'] ?? defaultDriver).toLowerCase();
  if (raw === 'local' || raw === 'memory') return raw;
  throw new Error(`Unsupported STORAGE_DRIVER: ${raw}`);
}

/** Build a StorageAdapter from STORAGE_DRIVER. Development processes share one directory by default. */
export function createStorageAdapter(
  options: CreateStorageAdapterOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): StorageAdapter {
  const driver = options.driver ?? resolveStorageDriver(env);
  const adapterOptions = options.signingSecret ? { signingSecret: options.signingSecret } : {};
  switch (driver) {
    case 'memory':
      return new InMemoryAdapter(adapterOptions);
    case 'local': {
      const rootDir = options.rootDir ?? env['STORAGE_LOCAL_ROOT'] ??
        (env['NODE_ENV'] === 'development' ? join(homedir(), '.local', 'share', 'forma-class', 'uploads') : undefined);
      if (!rootDir) throw new Error('STORAGE_LOCAL_ROOT required for STORAGE_DRIVER=local');
      return new LocalFilesystemAdapter(rootDir, adapterOptions);
    }
  }
}

// Fastify entrypoint detected by Vercel. Keep VPS api/worker entrypoints intact.
import { resolveApiOptions, startApi } from './bootstrap/api.js';
import { assertVercelStagingEnv } from './config/vercel.env.js';

assertVercelStagingEnv(process.env);
await startApi({ ...resolveApiOptions(), host: '0.0.0.0' });

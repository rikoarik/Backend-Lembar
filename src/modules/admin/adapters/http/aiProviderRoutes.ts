/**
 * AI Provider configuration routes — superadmin only.
 *
 * GET  /v1/admin/ai-provider        — read current config (API keys censored)
 * PATCH /v1/admin/ai-provider       — disabled until secure credential storage is available
 * POST /v1/admin/ai-provider/test   — live connectivity test against a provider
 */
import type { FastifyInstance } from 'fastify';
import { createJwtAuthMiddleware, requireRole } from '../../../../common/middleware/jwtMultiRoleAuth.js';
import type { Database } from '../../../../infrastructure/database/db.js';

export interface RegisterAiProviderRoutesOptions {
  db: Database;
  jwtSecret: string;
}

/** Show only first 4 + *** + last 4 chars of an API key */
function censorKey(key: string | null | undefined): string {
  if (!key || key.length < 9) return key ? '***' : '';
  return `${key.slice(0, 4)}***${key.slice(-4)}`;
}

/** Returns true if the caller sent a placeholder / blank — don't overwrite */
function isPlaceholder(value: string | null | undefined): boolean {
  if (value === undefined || value === null) return true;
  const v = value.trim();
  return v === '' || v === '***' || v.includes('***');
}

/** Provider endpoints are managed by deployment configuration, never by a request. */
export function resolveProviderTestUrl(configured: string, requested?: unknown): URL | null {
  try {
    const base = new URL(configured);
    if (
      base.protocol !== 'https:' ||
      base.username || base.password || base.search || base.hash
    ) return null;
    const normalize = (value: string) => value.replace(/\/+$/, '');
    if (requested !== undefined && requested !== null && requested !== '') {
      if (typeof requested !== 'string' || normalize(requested.trim()) !== normalize(configured)) return null;
    }
    base.pathname = normalize(base.pathname) + '/chat/completions';
    return base;
  } catch {
    return null;
  }
}

export async function registerAiProviderRoutes(
  app: FastifyInstance,
  options: RegisterAiProviderRoutesOptions,
): Promise<void> {
  const { db, jwtSecret } = options;
  const auth = createJwtAuthMiddleware({ secret: jwtSecret, db });
  const superadmin = requireRole(['superadmin']);

  // ── GET /v1/admin/ai-provider ────────────────────────────────────────────
  app.get('/v1/admin/ai-provider', { preHandler: [auth, superadmin] }, async (_request, reply) => {
    const env = process.env;

    return reply.status(200).send({
      data: {
        driver: env.AI_DRIVER ?? 'mock',
        // Primary (hermes / custom OpenAI-compatible)
        primaryBaseUrl: env.HERMES_BASE_URL ?? '',
        primaryApiKey: censorKey(env.HERMES_API_KEY),
        primaryModelId: env.AI_MODEL_ID ?? '',
        // Fallback (openai)
        fallbackBaseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com',
        fallbackApiKey: censorKey(env.OPENAI_API_KEY),
        fallbackModelId: env.OPENAI_MODEL_ID ?? 'gpt-4o-mini',
        timeoutMs: Number(env.AI_TIMEOUT_MS ?? 30000),
        maxTokens: Number(env.AI_MAX_TOKENS ?? 4096),
        imageEnabled: env.AI_IMAGE_ENABLED === 'true' || env.AI_IMAGE_ENABLED === '1',
        imageBaseUrl: env.AI_IMAGE_BASE_URL ?? 'https://api.x.ai/v1',
        imageApiKey: censorKey(env.AI_IMAGE_API_KEY),
        imageModelId: env.AI_IMAGE_MODEL_ID ?? 'grok-imagine-image',
        runtime: 'hermes',
        // Runtime status
        apiKeyPresent: Boolean(env.HERMES_API_KEY || env.OPENAI_API_KEY),
      },
    });
  });

  // ── PATCH /v1/admin/ai-provider ──────────────────────────────────────────
  app.patch('/v1/admin/ai-provider', { preHandler: [auth, superadmin] }, async (_request, reply) => {
    return reply.status(503).send({
      error: {
        code: 'PROVIDER_CONFIG_MANAGED',
        message: 'Konfigurasi provider dikelola melalui environment deployment. Perubahan dari dashboard sementara dinonaktifkan.',
      },
    });
  });

  // ── POST /v1/admin/ai-provider/test ──────────────────────────────────────
  app.post('/v1/admin/ai-provider/test', { preHandler: [auth, superadmin] }, async (request, reply) => {
    const body = request.body as {
      target?: 'primary' | 'fallback';
      baseUrl?: string;
      apiKey?: string;
      modelId?: string;
    } | undefined;

    const target = body?.target ?? 'primary';
    if (target !== 'primary' && target !== 'fallback') {
      return reply.status(400).send({ error: { code: 'BAD_REQUEST', message: 'Target provider tidak valid.' } });
    }
    if ([body?.baseUrl, body?.apiKey, body?.modelId].some((v) => v !== undefined && typeof v !== 'string')) {
      return reply.status(400).send({ error: { code: 'BAD_REQUEST', message: 'Konfigurasi provider tidak valid.' } });
    }

    // Resolve credentials: prefer request body (allows testing before saving),
    // fall back to current env
    const configuredBaseUrl =
      target === 'primary'
        ? (process.env.HERMES_BASE_URL ?? '')
        : (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com');
    const url = resolveProviderTestUrl(configuredBaseUrl, body?.baseUrl);
    if (!url) {
      return reply.status(400).send({ error: { code: 'PROVIDER_URL_NOT_APPROVED', message: 'Gunakan endpoint HTTPS yang sudah dikonfigurasi pada deployment.' } });
    }

    const rawApiKey =
      !isPlaceholder(body?.apiKey)
        ? body!.apiKey!.trim()
        : target === 'primary'
          ? (process.env.HERMES_API_KEY ?? '')
          : (process.env.OPENAI_API_KEY ?? '');

    const modelId =
      !isPlaceholder(body?.modelId)
        ? body!.modelId!.trim()
        : target === 'primary'
          ? (process.env.AI_MODEL_ID ?? 'gpt-3.5-turbo')
          : (process.env.OPENAI_MODEL_ID ?? 'gpt-4o-mini');

    if (!rawApiKey) {
      return reply.status(400).send({ error: { code: 'BAD_REQUEST', message: 'API key tidak boleh kosong.' } });
    }

    try {
      const resp = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rawApiKey}`,
        },
        body: JSON.stringify({
          model: modelId,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });

      if (resp.ok) {
        return reply.status(200).send({
          data: { ok: true, status: resp.status, message: 'Koneksi berhasil.' },
        });
      }

      const errMsg = `HTTP ${resp.status}`;
      return reply.status(200).send({
        data: { ok: false, status: resp.status, message: errMsg },
      });
    } catch (err: any) {
      const isTimeout = err?.name === 'AbortError';
      return reply.status(200).send({
        data: {
          ok: false,
          status: 0,
          message: isTimeout ? 'Timeout — provider tidak merespons dalam 15 detik.' : 'Koneksi provider gagal.',
        },
      });
    }
  });
}

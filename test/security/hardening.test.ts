import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { assertHostedSecurity } from '../../src/config/security.env.js';
import { safeCsvCell, safeRequestUrl } from '../../src/common/security/safeOutput.js';
import { resolveProviderTestUrl } from '../../src/modules/admin/adapters/http/aiProviderRoutes.js';
import { registerWebhookRoutes } from '../../src/modules/payment/adapters/http/webhookRoutes.js';

describe('security hardening', () => {
  it('blocks weak or absent signing secrets and missing hosted database config', () => {
    expect(() => assertHostedSecurity({ NODE_ENV: 'production' })).toThrow(/JWT_SECRET/);
    expect(() => assertHostedSecurity({ APP_ENV: 'production', JWT_SECRET: 'x'.repeat(64) })).toThrow();
    expect(() => assertHostedSecurity({
      APP_ENV: 'production',
      JWT_SECRET: 'test-only-strong-signing-value-0a5e7bc29d8f',
    })).toThrow(/DATABASE_URL/);
    expect(() => assertHostedSecurity({ NODE_ENV: 'test' })).not.toThrow();
  });

  it('removes capability tokens and query data from access logs', () => {
    expect(safeRequestUrl('/v1/public/shares/token-value/attempts?code=private')).toBe('/v1/public/shares/[redacted]/attempts');
    expect(safeRequestUrl('/v1/auth/google/callback?code=private')).toBe('/v1/auth/google/callback');
  });

  it('neutralizes CSV formulas and keeps normal data', () => {
    expect(safeCsvCell('=1+1')).toBe('"\'=1+1"');
    expect(safeCsvCell('   @SUM(1)')).toBe('"\'   @SUM(1)"');
    expect(safeCsvCell('A, B')).toBe('"A, B"');
    expect(safeCsvCell('A"B')).toBe('"A""B"');
  });

  it('does not let a caller redirect stored provider credentials', () => {
    const configured = 'https://provider.example/v1';
    expect(resolveProviderTestUrl(configured)?.href).toBe(configured + '/chat/completions');
    expect(resolveProviderTestUrl(configured, 'https://other.example/v1')).toBeNull();
    expect(resolveProviderTestUrl('http://provider.example/v1')).toBeNull();
    expect(resolveProviderTestUrl('https://user:pass@provider.example/v1')).toBeNull();
  });

  it('preserves the exact webhook JSON used for signature verification', async () => {
    const app = Fastify();
    const handleWebhook = vi.fn().mockResolvedValue({ orderId: 'test', newStatus: 'paid', planTransitioned: true });
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'test-only-secret');
    try {
      await registerWebhookRoutes(app, {
        paymentService: { handleWebhook } as never,
        db: {} as never,
        jwtSecret: 'test-only',
      });
      const body = '{  "id": "test", "type": "payment_intent.succeeded" }';
      const response = await app.inject({
        method: 'POST',
        url: '/v1/payment/webhook',
        headers: { 'x-gateway': 'stripe', 'stripe-signature': 'test', 'content-type': 'application/json' },
        payload: body,
      });
      expect(response.statusCode).toBe(200);
      expect(handleWebhook).toHaveBeenCalledWith(expect.objectContaining({ rawBody: body }));
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });
});

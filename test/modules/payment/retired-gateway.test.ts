import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { registerWebhookRoutes } from '../../../src/modules/payment/adapters/http/webhookRoutes.js';
import { PaymentService } from '../../../src/modules/payment/application/PaymentService.js';

describe('retired payment gateway', () => {
  it('rejects retired gateway callbacks before touching orders', async () => {
    const app = Fastify();
    const handleWebhook = vi.fn();
    try {
      await registerWebhookRoutes(app, {
        paymentService: { handleWebhook } as never,
        db: {} as never,
        jwtSecret: 'secret',
      });
      const response = await app.inject({
        method: 'POST',
        url: '/v1/payment/webhook',
        headers: { 'x-gateway': 'pakasir' },
        payload: { order_id: 'order-1', status: 'completed', amount: 49000 },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('PAYMENT_GATEWAY_INVALID');
      expect(handleWebhook).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('no longer exposes the retired checkout route', async () => {
    const app = Fastify();
    const createOrder = vi.fn();
    try {
      await registerWebhookRoutes(app, {
        paymentService: { createOrder } as never,
        db: {} as never,
        jwtSecret: 'secret',
      });
      const response = await app.inject({
        method: 'POST',
        url: '/v1/payment/pakasir/create-order',
        payload: { orderId: 'order-1', toPlan: 'pro' },
      });
      expect(response.statusCode).toBe(404);
      expect(createOrder).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects unsupported gateway at the service boundary as well', async () => {
    const findByExternalOrderId = vi.fn();
    const service = new PaymentService({ findByExternalOrderId } as never, {} as never);
    await expect(
      service.handleWebhook({
        gateway: 'pakasir',
        parsed: { order_id: 'order-1', status: 'completed' },
        rawBody: '{}',
        signature: undefined,
      }),
    ).rejects.toThrow();
    expect(findByExternalOrderId).not.toHaveBeenCalled();
  });
});

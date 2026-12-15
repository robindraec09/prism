// tests/orders.test.ts
import { expect, test } from 'prismtest';
import { bearerAuth } from 'prismtest/api';

test('creates an order', async ({ api }) => {
  const admin = api.extend({ middleware: [bearerAuth(process.env.API_TOKEN ?? '')] });

  const res = await admin.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } });
  await expect(res).toHaveStatus(201);
  const order = res.json<{ id: string }>();

  // A function is sent again until the assertion passes (expect timeout, default 5 s).
  await expect((signal) => admin.get(`/orders/${order.id}`, { signal })).toHaveJsonPath(
    '$.state',
    'paid',
  );
  await expect(admin.get(`/orders/${order.id}`)).toMatchSchema({
    type: 'object',
    required: ['id', 'state'],
  });
  await expect(admin.get('/health')).toRespondWithin(500);
});

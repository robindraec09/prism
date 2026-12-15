// tests/two-windows.test.ts
import { by, expect, launch, test } from 'prismtest';

test('admin sees the new order', async ({ app }) => {
  // A second session: the config's `use` plus these options.
  const admin = await launch({ viewport: { width: 1440, height: 900 } });
  try {
    await app.navigate('/shop');
    await app.tap(by.role('button', { name: 'Buy now' }));
    await admin.navigate('/admin/orders');
    await expect(admin.find(by.role('row'))).not.toHaveCount(0);
  } finally {
    await admin.close();
  }
});

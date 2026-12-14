import { by, expect, test } from 'prismtest';

test('starts empty', async ({ app }) => {
  await app.navigate('/cart');
  await expect(app.find(by.text('Your cart is empty'))).toBeVisible();
});

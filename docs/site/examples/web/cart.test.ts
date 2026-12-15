// tests/cart.test.ts
import { by, expect, test } from 'prismtest';

test.describe('cart @smoke', () => {
  test.beforeEach(async ({ app }) => {
    await app.navigate('/shop');
  });

  test('adds an item', async ({ app }) => {
    await app.tap(by.role('button', { name: 'Add T-shirt to cart' }));
    await app.tap(by.role('link', { name: 'Cart' }));
    await expect(app.find(by.role('listitem'))).toHaveCount(1);
    await expect(app.find(by.testId('total'))).toHaveText('€19.00');
  });

  test('searches the catalogue', async ({ app }) => {
    await app.fill(by.label('Search'), 'shirt');
    await expect(app.find(by.label('Search'))).toHaveValue('shirt');
    await expect(app.find(by.text(/T-shirt/))).toBeVisible();
  });
});

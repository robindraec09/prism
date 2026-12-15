// tests/sign-in.test.ts
import { by, expect, test } from 'prismtest';

test('signs in', async ({ app }) => {
  await app.navigate('/login');
  await app.fill(by.label('Email'), 'ada@example.com');
  await app.fill(by.label('Password'), process.env.PASSWORD ?? '', { secret: true });
  await app.tap(by.role('button', { name: 'Sign in' }));
  await expect(app.find(by.text('Welcome, Ada'))).toBeVisible();
});

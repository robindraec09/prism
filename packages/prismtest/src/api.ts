/**
 * `prismtest/api`: Prism's HTTP engine and API testing helpers, for use next
 * to the `api` fixture: auth middleware (`bearerAuth`, `basicAuth`,
 * `apiKeyAuth`, `oauth2ClientCredentials`), `validateSchema`, JSON paths,
 * session sharing with UI tests (`applySession`, `readSession`,
 * `exportSession`, `importSession`) and `createHttpClient` for clients of
 * your own. Everything `@prismtest/api` exports.
 *
 * @example
 * ```ts
 * import { test } from 'prismtest';
 * import { bearerAuth } from 'prismtest/api';
 *
 * test('lists orders as admin', async ({ api }) => {
 *   const admin = api.extend({ middleware: [bearerAuth(process.env.ADMIN_TOKEN ?? '')] });
 *   await admin.get('/admin/orders');
 * });
 * ```
 *
 * @packageDocumentation
 */

export * from '@prismtest/api';

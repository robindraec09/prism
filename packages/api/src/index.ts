/**
 * `@prismtest/api`: Prism's HTTP engine and API testing layer. One request
 * pipeline (defaults, middleware, transport, metrics hooks) serves API tests
 * and load tests. On top of it: auth middleware (API-2), retrying response
 * assertions (API-3), JSON Schema and OpenAPI 3.x validation (API-4), a GraphQL client and
 * GraphQL assertions (API-5), the `api` test fixture
 * and session sharing with UI tests (API-8). See
 * `docs/design/http-engine.md` and `docs/design/api-testing.md`.
 *
 * @example
 * ```ts
 * import { createHttpClient } from '@prismtest/api';
 *
 * const api = createHttpClient({ baseURL: 'http://localhost:3000' });
 * const order = await api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } }).json();
 * await api.close();
 * ```
 *
 * @packageDocumentation
 */

export {
  createHttpClient,
  type BodylessRequestOptions,
  type GraphQLResponsePromise,
  type HttpClient,
  type ResponsePromise,
} from './client.js';
export { CookieJar, type Cookie, type CookieJarOptions, type CookieSameSite } from './cookies.js';
export {
  HttpBodyTooLargeError,
  HttpRequestError,
  HttpTimeoutError,
  type HttpErrorCode,
  type TimeoutPhase,
} from './errors.js';
export { MASK, maskHeaders, maskUrl, registerSecretQueryParam, serializeRequest } from './mask.js';
export { HttpResponse } from './response.js';
export {
  parseRetryAfter,
  retry,
  type RetryContext,
  type RetryEvent,
  type RetryOptions,
} from './retry.js';
export type {
  FormFields,
  HeaderInput,
  HttpClientOptions,
  HttpMethod,
  HttpTimings,
  MetricsHook,
  Middleware,
  MultipartFields,
  MultipartFile,
  MultipartValue,
  PreparedRequest,
  QueryParams,
  QueryValue,
  RedirectPolicy,
  RequestHandler,
  RequestMetrics,
  RequestOptions,
  ResponseBodyMode,
  SerializedRequest,
  StaleConnectionRetry,
  StreamBody,
} from './types.js';

export {
  OAuth2Error,
  apiKeyAuth,
  basicAuth,
  bearerAuth,
  oauth2AuthorizationCode,
  oauth2ClientCredentials,
  pkce,
  type ApiKeyAuthOptions,
  type OAuth2AuthorizationCodeMiddleware,
  type OAuth2AuthorizationCodeOptions,
  type OAuth2AuthorizationRequest,
  type OAuth2AuthorizationResult,
  type OAuth2Authorize,
  type OAuth2ClientCredentialsOptions,
  type OAuth2Middleware,
  type PkcePair,
  type TokenSource,
} from './auth.js';
export {
  expect,
  type OpenApiExpectOptions,
  type ResponseAssertions,
  type ResponseSource,
  type SendRequest,
  type StatusClass,
} from './expect.js';
export {
  apiFixture,
  apiFixtures,
  checkApiConfig,
  createApiClient,
  type ApiClient,
  type ApiClientOptions,
  type ApiConfig,
  type ApiFixtures,
} from './fixture.js';
export {
  GraphQLResponseError,
  formatGraphQLError,
  formatGraphQLPath,
  parseGraphQLResponse,
  type GraphQLErrorMatch,
  type GraphQLFormattedError,
  type GraphQLRequestOptions,
  type GraphQLResult,
} from './graphql.js';
export {
  formatJsonPath,
  getJsonPath,
  parseJsonPath,
  type JsonPathResult,
  type JsonPathSegment,
} from './json-path.js';
export {
  OpenApiSpec,
  formatOpenApiError,
  loadOpenApi,
  type OpenApiDocument,
  type OpenApiError,
  type OpenApiErrorLocation,
  type OpenApiHeaders,
  type OpenApiOperation,
  type OpenApiOptions,
  type OpenApiRequest,
  type OpenApiResponse,
  type OpenApiResult,
  type ValidateResponseOptions,
} from './openapi.js';
export {
  validateSchema,
  type JsonSchema,
  type JsonSchemaDraft,
  type SchemaError,
  type SchemaResult,
  type ValidateSchemaOptions,
} from './schema.js';
export {
  ApiSession,
  applySession,
  exportSession,
  importSession,
  readSession,
  type SessionCookie,
  type SessionCookieStore,
} from './session.js';

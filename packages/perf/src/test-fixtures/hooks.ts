import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** Worker flags that let test workers load `@prismtest/api` from its sources. */
export const sourceExecArgv: readonly string[] = [
  '--import',
  new URL('./register-api-source-hooks.mjs', import.meta.url).href,
];

/** A fixture module's URL. */
export const fixture = (name: string): URL => new URL(`./${name}`, import.meta.url);

/** Env var the fixtures read their target base URL from. */
export const TARGET_ENV = 'PRISM_PERF_TARGET';

/** Starts a local `node:http` server on a free port. */
export async function startServer(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

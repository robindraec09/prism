// Test-only module hooks for load-engine workers that run from sources: `@prismtest/api`
// resolves to that package's TypeScript sources (so tests do not need `pnpm build` first), and
// those files are transpiled with TypeScript because they use syntax Node's type stripping
// cannot erase (parameter properties). Registered by register-api-source-hooks.mjs.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';

const API_SRC = new URL('../../../api/src/', import.meta.url).href;
const API_INDEX = `${API_SRC}index.ts`;
const require = createRequire(import.meta.url);
let ts;

export function resolve(specifier, context, next) {
  return next(specifier === '@prismtest/api' ? API_INDEX : specifier, context);
}

export function load(url, context, next) {
  if (!url.startsWith(API_SRC) || !url.endsWith('.ts')) return next(url, context);
  ts ??= require('typescript');
  const file = fileURLToPath(url);
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      verbatimModuleSyntax: true,
    },
  });
  return { format: 'module', source: outputText, shortCircuit: true };
}

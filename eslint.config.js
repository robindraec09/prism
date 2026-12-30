// @ts-check
import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '**/dist/',
      '**/coverage/',
      '**/node_modules/',
      'prism-report/',
      'test-results/',
      // Gradle project: its build output contains generated JavaScript (lint reports).
      'packages/android-agent/**',
      'tests/reference/apps/android/**',
      'packages/android/.spike-out/',
      // VitePress dev cache of the docs site (its build output is under dist/, above).
      'docs/site/.vitepress/cache/',
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.strict,
  tseslint.configs.stylistic,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  // CommonJS files get require, module and exports as globals.
  {
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
  },
  // The CommonJS smoke test (P0-16) must use require(): that is what it tests.
  {
    files: ['tests/cjs-smoke/**/*.cjs', 'tests/cjs-smoke/**/*.cts'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  // Must stay last: turns off every rule that would conflict with Prettier.
  prettier,
);

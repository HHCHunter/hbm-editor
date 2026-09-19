import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '.runtime/**', '.cache/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['apps/editor/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks, 'jsx-a11y': jsxA11y },
    rules: { ...reactHooks.configs.recommended.rules, ...jsxA11y.flatConfigs.recommended.rules },
  },
  {
    files: [
      'packages/server/**/*.ts',
      'packages/*/scripts/**/*.ts',
      'apps/editor/e2e/**/*.ts',
      'apps/editor/*.config.ts',
      'scripts/**/*.mjs',
      'tools/**/*.mjs',
      '*.js',
    ],
    languageOptions: { globals: globals.node },
  },
  {
    // Format and scene code also runs in the browser, so file access and zlib stay on the server.
    files: ['packages/formats/src/**/*.ts', 'packages/scene/src/**/*.ts', 'packages/sim/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', 'fs', 'fs/*', 'path', 'zlib', 'crypto', 'buffer'],
              message: 'Format code must run in the browser too; do Node work in the server or scripts.',
            },
          ],
        },
      ],
    },
  },
  {
    // Routine base classes spell out the engine's virtual signatures; overrides use the arguments.
    files: ['packages/sim/src/**/*.ts'],
    rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }] },
  },
);

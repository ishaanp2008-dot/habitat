import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

// The core must be deterministic: time and randomness come in through a Clock and a seeded Rng.
// Only these entry points may read the real clock or the platform random source.
const edgeFiles = [
  'src/cli/**/*.ts',
  'src/api/server.ts',
  'src/mcp/**/*.ts',
  'src/ingest/http.ts',
  'src/core/system-clock.ts',
];

const clockMessage = 'Read time from an injected Clock.';
const randomMessage = 'Draw from a seeded Rng.';

// node:crypto exports that draw from the platform random source. Hashing stays allowed.
const cryptoRandom = [
  'getRandomValues',
  'randomBytes',
  'randomFill',
  'randomFillSync',
  'randomInt',
  'randomUUID',
  'webcrypto',
];

const nondeterminism = {
  'no-restricted-properties': [
    'error',
    { object: 'Date', property: 'now', message: clockMessage },
    { object: 'performance', property: 'now', message: clockMessage },
    { object: 'process', property: 'hrtime', message: clockMessage },
    { object: 'Math', property: 'random', message: randomMessage },
    ...cryptoRandom.map((property) => ({ object: 'crypto', property, message: randomMessage })),
  ],
  'no-restricted-syntax': [
    'error',
    {
      selector: "NewExpression[callee.name='Date']",
      message: 'Use IsoDate or IsoTimestamp from src/core/date.ts; Date is for edge files only.',
    },
    {
      selector: "CallExpression[callee.name='Date']",
      message: 'Date() reads the real clock; use an injected Clock.',
    },
    {
      selector:
        "MemberExpression[object.name='globalThis'][property.name=/^(Date|performance|crypto)$/]",
      message: 'Time and randomness come in through an injected Clock and a seeded Rng.',
    },
  ],
  'no-restricted-imports': [
    'error',
    ...['node:crypto', 'crypto'].map((name) => ({
      name,
      importNames: cryptoRandom,
      message: randomMessage,
    })),
  ],
};

const nondeterminismOff = Object.fromEntries(
  Object.keys(nondeterminism).map((rule) => [rule, 'off']),
);

export default defineConfig(
  globalIgnores(['coverage/', '.data/']),
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['eslint.config.js'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
    rules: {
      ...nondeterminism,
      eqeqeq: 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { allowDefaultCaseForExhaustiveSwitch: false, requireDefaultForNonUnion: true },
      ],
    },
  },
  {
    files: edgeFiles,
    rules: nondeterminismOff,
  },
);

/** Local regression tests; no Apps Script deployment or credentials required. */
export default {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/unit/**/*.spec.ts'],
  clearMocks: true,
};

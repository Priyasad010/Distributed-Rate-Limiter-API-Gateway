module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  transform: { '^.+\\.(t|j)s$': 'ts-jest' },
  testEnvironment: 'node',
  coverageDirectory: '../coverage',
  // Unit coverage targets logic. Wiring (modules, controllers, DTOs, bootstrap, thin infra wrappers)
  // is exercised by the e2e suites instead.
  collectCoverageFrom: [
    '**/*.ts',
    '!**/*.spec.ts',
    '!main.ts',
    '!**/*.module.ts',
    '!**/*.dto.ts',
    '!**/*.controller.ts',
    '!**/decorators/**',
    '!infrastructure/**',
  ],
  coverageThreshold: {
    global: { statements: 90, branches: 80, functions: 85, lines: 90 },
  },
};

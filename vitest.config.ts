import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    pool: 'threads',
    isolate: false,
    maxWorkers: 5,
    injectCjsGlobals: false,
    disableConsoleIntercept: true,
    projects: [
      {
        test: {
          name: 'behavioral',
          environment: 'node',
          include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'architecture',
          environment: 'node',
          include: ['tests/architecture/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          environment: 'node',
          testTimeout: 30_000,
          include: ['tests/integration/**/*.test.ts'],
        },
      },
    ],
  },
})

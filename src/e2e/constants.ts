import type * as fc from 'fast-check'

// Raise for a longer run, as `PROPERTY_RUNS=3000 bun test src/e2e --timeout 1200000`.
// biome-ignore lint/style/noProcessEnv: The run count is one of the two settings of the random tests.
const numRuns = Number(process.env.PROPERTY_RUNS ?? 300)

// A fixed seed, so a run and its failure replay the same on CI.
// biome-ignore lint/style/noProcessEnv: The seed is the other setting of the random tests.
const seed = Number(process.env.PROPERTY_SEED ?? 20261227)

export const runOptions: fc.Parameters<unknown> = { numRuns, seed }

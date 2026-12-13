import type { ErrorContext, OnErrorFn } from '../types.js'

// onError is where errors get reported, so one it throws has nowhere to go and is swallowed, as
// is the rejection of an onError that is async.
export const reportError = (
  onError: OnErrorFn | undefined,
  error: unknown,
  context: ErrorContext,
): void => {
  const swallowRejection = async (promise: Promise<unknown>): Promise<void> => {
    try {
      await promise
    } catch {}
  }

  try {
    const result: unknown = onError?.(error, context)

    if (result instanceof Promise) {
      void swallowRejection(result)
    }
  } catch {}
}

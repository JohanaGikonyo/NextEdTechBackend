import { AsyncLocalStorage } from 'node:async_hooks';

/** The part of a Workers ExecutionContext needed to keep a job running. */
export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

const currentRequest = new AsyncLocalStorage<WaitUntil | undefined>();

/**
 * Runs a request's handling with its Workers execution context, so jobs it
 * starts in the background can ask Workers to wait for them.
 */
export function withExecutionContext<T>(context: WaitUntil | undefined, handle: () => T): T {
  return currentRequest.run(context, handle);
}

/**
 * Keeps a background job running after the response is sent. On Workers the
 * request would otherwise end, and the job with it; on Node it runs anyway.
 */
export function keepRunning(job: Promise<unknown>): void {
  currentRequest.getStore()?.waitUntil(job.catch(() => undefined));
}

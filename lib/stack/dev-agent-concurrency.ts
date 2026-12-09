/**
 * How many integrated dev agent runs may execute at once, platform-wide: the
 * `maxConcurrency` of the worker's SQS event source mapping
 * (./dev-agent-worker.ts). The queue is FIFO with one message group per app, so
 * the effective figure is min(this, apps with a pending turn).
 *
 *   absent or blank → DEFAULT_WORKER_CONCURRENCY.
 *   an integer in [MIN, MAX] → that figure. SQS bounds an event source mapping's
 *     maximum concurrency to 2..1000.
 *   anything else → the synth FAILS (a typo must not deploy as some other cap).
 *
 * The worker has NO reserved concurrency (only the kill switch sets it, to 0, by
 * hand): its runs draw from the account's unreserved pool, shared with the tenant
 * app backends (./reserved-concurrency.ts). Only meaningful with devAgentWorker=true.
 */
export const CONCURRENCY_PARAM = "devAgentWorkerConcurrency";
export const DEFAULT_WORKER_CONCURRENCY = 50;
export const MIN_WORKER_CONCURRENCY = 2;
export const MAX_WORKER_CONCURRENCY = 1000;

export function devAgentWorkerConcurrency(env = process.env): number {
  const raw = env[CONCURRENCY_PARAM]?.trim();
  if (raw === undefined || raw === "") return DEFAULT_WORKER_CONCURRENCY;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < MIN_WORKER_CONCURRENCY || n > MAX_WORKER_CONCURRENCY) {
    throw new Error(
      `${CONCURRENCY_PARAM} must be an integer from ${MIN_WORKER_CONCURRENCY} to ${MAX_WORKER_CONCURRENCY} (got "${raw.slice(0, 40)}")`
    );
  }
  return n;
}

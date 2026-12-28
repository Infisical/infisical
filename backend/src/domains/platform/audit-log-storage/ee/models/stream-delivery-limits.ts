// Their own module so the e2e suite can swap in shorter values (vitest.e2e.config.mts). Read them where they are used,
// never copy them into a const or a static, or the swap stops reaching the code.

// The first writer for a stream enqueues a flush delayed by this window; writers within it are covered by that job.
export const FLUSH_DEBOUNCE_MS = 5_000;

// A delivery that fails this many times is dropped: there is no dead letter queue.
export const MAX_ATTEMPTS = 5;

// Raised under the lock when another approval landed after the read, so this one completes the request without a
// prepared grant. Never leaves the decision service.
export class CompletedConcurrentlyError extends Error {}

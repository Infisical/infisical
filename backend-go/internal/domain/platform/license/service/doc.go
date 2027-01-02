// Package service is the License domain: what an org or the instance is entitled to, and the usage
// reported to the License Server for billing.
//
// Three services share one usage queue and nothing else:
//   - Service answers entitlement questions (GetPlan, seat usage, the instance's own license).
//   - Metering is what other domains call after a metered write.
//   - Reporter is the queue worker that counts and sends; only the composition root calls it.
//
// License owns no tables and never joins a caller's transaction: it hands out values before the
// transaction, and the domain owning the rows does the locked count.
package service

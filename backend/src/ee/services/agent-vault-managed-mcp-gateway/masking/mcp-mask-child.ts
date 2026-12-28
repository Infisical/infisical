// The masking child process, started by mcp-mask-pool.ts with an empty environment. Native RE2 can't be interrupted,
// so replies are masked here, where a job that runs too long is ended by killing the process. Import only relative
// files that import re2 or each other: no config, logger or telemetry, which would need the app's environment.
import type { TMcpMaskChildMessage, TMcpMaskJobMessage } from "./mcp-mask-ipc";
import { compileMcpMasker, TMcpMasker, TMcpMaskOutcome } from "./mcp-masker";
import { MCP_MASK_POOL_LIMITS, MCP_MASKING_WITHHELD_REASONS } from "./mcp-masking-constants";

const maskers = new Map<string, TMcpMasker>();

const maskerFor = (job: TMcpMaskJobMessage) => {
  const cached = maskers.get(job.rulesKey);
  if (cached) return cached;
  const masker = compileMcpMasker(job.rules);
  if (maskers.size >= MCP_MASK_POOL_LIMITS.childMaxCachedMaskers) {
    maskers.delete(maskers.keys().next().value as string);
  }
  maskers.set(job.rulesKey, masker);
  return masker;
};

const send = (message: TMcpMaskChildMessage) => {
  process.send?.(message);
};

// A job runs to its end before the next message is read, and nothing of a reply outlives its handler.
process.on("message", (job: TMcpMaskJobMessage) => {
  const started = performance.now();
  let outcome: TMcpMaskOutcome;
  try {
    const masker = maskerFor(job);
    outcome = job.kind === "body" ? masker.maskJsonBody(job.data) : masker.maskSseEventData(job.data);
  } catch {
    outcome = { withheld: true, reason: MCP_MASKING_WITHHELD_REASONS.failed };
  }
  const replace = process.memoryUsage.rss() > MCP_MASK_POOL_LIMITS.childMaxRssMb * 1024 * 1024;
  send({ type: "result", jobId: job.jobId, outcome, elapsedMs: performance.now() - started, replace });
});

// The API process is gone, so there is nobody left to answer.
process.on("disconnect", () => process.exit(0));

send({ type: "ready" });

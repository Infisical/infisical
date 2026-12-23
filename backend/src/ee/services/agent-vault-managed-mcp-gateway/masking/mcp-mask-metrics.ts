import { isTelemetryEnabled, resolveCoreMeter } from "@app/lib/telemetry/metrics";

// Closed enums only: no org, service or rule ever becomes a label.
export const MCP_MASK_METRIC_OUTCOMES = ["unchanged", "masked", "withheld", "too-slow", "busy", "failed"] as const;
export type TMcpMaskMetricOutcome = (typeof MCP_MASK_METRIC_OUTCOMES)[number];

export const MCP_MASK_CHILD_RESTART_REASONS = ["too-slow", "crashed", "failed-start", "over-memory"] as const;
export type TMcpMaskChildRestartReason = (typeof MCP_MASK_CHILD_RESTART_REASONS)[number];

type TMeter = ReturnType<typeof resolveCoreMeter>;
let instruments: {
  jobs: ReturnType<TMeter["createCounter"]>;
  durationMs: ReturnType<TMeter["createHistogram"]>;
  queueWaitMs: ReturnType<TMeter["createHistogram"]>;
  queueDepth: ReturnType<TMeter["createUpDownCounter"]>;
  childRestarts: ReturnType<TMeter["createCounter"]>;
} | null = null;

// Resolved on first use, after setupTelemetry has installed the real meter provider.
const getInstruments = () => {
  if (!instruments) {
    const meter = resolveCoreMeter();
    instruments = {
      jobs: meter.createCounter("infisical.agent_vault.managed_mcp.masking.job.count", {
        description: "Replies the managed MCP gateway sent to be masked, by how masking ended.",
        unit: "{job}"
      }),
      durationMs: meter.createHistogram("infisical.agent_vault.managed_mcp.masking.job.duration", {
        description: "Time the masking child process spent masking one reply, measured in the child.",
        unit: "ms"
      }),
      queueWaitMs: meter.createHistogram("infisical.agent_vault.managed_mcp.masking.queue.wait", {
        description: "Time a reply waited on this pod before the masking child process took it.",
        unit: "ms"
      }),
      queueDepth: meter.createUpDownCounter("infisical.agent_vault.managed_mcp.masking.queue.depth", {
        description: "Replies waiting for or running in this pod's masking child process.",
        unit: "{job}"
      }),
      childRestarts: meter.createCounter("infisical.agent_vault.managed_mcp.masking.child.restart.count", {
        description: "Times this pod's masking child process was replaced, by why.",
        unit: "{restart}"
      })
    };
  }
  return instruments;
};

const safely = (record: () => void) => {
  try {
    if (isTelemetryEnabled()) record();
  } catch {
    // metrics must never break the path they observe
  }
};

export const recordMcpMaskJob = (outcome: TMcpMaskMetricOutcome) =>
  safely(() => getInstruments().jobs.add(1, { "mcp.masking_outcome": outcome }));

export const recordMcpMaskDuration = (ms: number) => safely(() => getInstruments().durationMs.record(ms));

export const recordMcpMaskQueueWait = (ms: number) => safely(() => getInstruments().queueWaitMs.record(ms));

export const recordMcpMaskQueueDepth = (delta: 1 | -1) => safely(() => getInstruments().queueDepth.add(delta));

export const recordMcpMaskChildRestart = (reason: TMcpMaskChildRestartReason) =>
  safely(() => getInstruments().childRestarts.add(1, { "mcp.masking_restart_reason": reason }));

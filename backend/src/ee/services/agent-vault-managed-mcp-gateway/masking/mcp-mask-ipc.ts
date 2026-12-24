import type { TMcpMaskingRules, TMcpMaskOutcome } from "./mcp-masker";

export type TMcpMaskKind = "body" | "event";

// Parent to child. The rules ride on every job, so a child started after a kill needs nothing replayed.
export type TMcpMaskJobMessage = {
  type: "mask";
  jobId: number;
  rulesKey: string;
  rules: TMcpMaskingRules;
  kind: TMcpMaskKind;
  data: string;
};

// Child to parent.
export type TMcpMaskChildMessage =
  | { type: "ready" }
  // `replace` asks for a new child after this reply: this one holds more memory than it may keep.
  | { type: "result"; jobId: number; outcome: TMcpMaskOutcome; elapsedMs: number; replace?: boolean };

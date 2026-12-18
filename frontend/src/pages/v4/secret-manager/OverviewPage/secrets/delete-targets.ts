import type { Resource } from "../secrets-model";

export type DeleteTarget = Extract<Resource, { kind: "secret" | "folder" }>;
export type DeleteOutcome = {
  environment: string;
  targets: DeleteTarget[];
  status: "deleted" | "held" | "failed";
  message?: string;
  held?: { environment: string; path: string; requestId?: string }[];
};

const listFormat = new Intl.ListFormat("en");
export const formatList = (items: string[]) => listFormat.format(items);

export const outcomeKey = (outcome: DeleteOutcome) =>
  `${outcome.environment}:${outcome.targets[0]?.kind}`;

export const targetNoun = (targets: { kind: Resource["kind"] }[], count: number) => {
  const kinds = new Set(targets.map((target) => target.kind));
  if (kinds.size > 1) return count === 1 ? "item" : "items";
  if (kinds.has("folder")) return count === 1 ? "folder" : "folders";
  return count === 1 ? "secret" : "secrets";
};

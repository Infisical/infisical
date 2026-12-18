import { toast } from "../../../../access/toast";
import type { TargetOutcome } from "../row-actions/types";

const listFormat = new Intl.ListFormat("en");
const list = (labels: string[]) => listFormat.format(labels);

export const reportOutcomes = (
  outcomes: readonly TargetOutcome[],
  labelOf: (environment: string) => string,
  { done, failed, skipped: kept }: { done: string; failed: string; skipped?: string }
) => {
  const names = (status: TargetOutcome["status"]) =>
    outcomes
      .filter((outcome) => outcome.status === status)
      .map((outcome) => labelOf(outcome.environment));
  const written = names("written");
  const held = names("held");
  const skipped = names("skipped");
  const failures = outcomes.filter((outcome) => outcome.status === "failed");
  const notes = [
    written.length > 0 && `${done} in ${list(written)}`,
    held.length > 0 && `Change request opened for ${list(held)}`,
    skipped.length > 0 && `${kept ?? "Skipped"} in ${list(skipped)}`
  ].filter(Boolean) as string[];
  if (failures.length) {
    const reasons = [...new Set(failures.flatMap((outcome) => outcome.error ?? []))];
    toast({
      tone: "bad",
      title: `${failed} in ${list(failures.map((outcome) => labelOf(outcome.environment)))}`,
      description: [...reasons, ...notes].join(". ")
    });
    return;
  }
  if (!written.length && held.length) {
    toast({
      title: notes[0],
      description: [
        "A change policy covers this folder, so the change waits for review",
        ...notes.slice(1)
      ].join(". ")
    });
    return;
  }
  toast({
    tone: written.length ? "ok" : undefined,
    title: notes[0],
    description: notes.slice(1).join(". ") || undefined
  });
};

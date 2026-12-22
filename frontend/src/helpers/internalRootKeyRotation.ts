import type {
  TInternalRootKeyGeneration,
  TInternalRootKeyReencryptionProgress
} from "@app/hooks/api/admin/types";

export enum InternalRootKeyRotationPhase {
  Idle = "idle",
  Staged = "staged",
  ReencryptionNotStarted = "reencryption-not-started",
  Reencrypting = "reencrypting",
  ReadyToRemove = "ready-to-remove"
}

export type TInternalRootKeyRotationState = {
  phase: InternalRootKeyRotationPhase;
  retiringVersion: number | null;
};

export const getInternalRootKeyRotationState = (
  generations: TInternalRootKeyGeneration[],
  progress: TInternalRootKeyReencryptionProgress
): TInternalRootKeyRotationState => {
  if (generations.some((generation) => generation.status === "staged"))
    return { phase: InternalRootKeyRotationPhase.Staged, retiringVersion: null };

  const retiring = generations.find((generation) => generation.status === "retiring");
  if (!retiring) return { phase: InternalRootKeyRotationPhase.Idle, retiringVersion: null };

  if (progress.status === "complete")
    return { phase: InternalRootKeyRotationPhase.ReadyToRemove, retiringVersion: retiring.version };
  if (progress.status === "in_progress")
    return { phase: InternalRootKeyRotationPhase.Reencrypting, retiringVersion: retiring.version };
  return {
    phase: InternalRootKeyRotationPhase.ReencryptionNotStarted,
    retiringVersion: retiring.version
  };
};

export const formatReencryptionPercent = (progress: number) =>
  `${Math.min(100, Math.max(0, Math.floor(progress)))}%`;

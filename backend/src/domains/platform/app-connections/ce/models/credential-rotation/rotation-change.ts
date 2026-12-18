import { RuleViolationError } from "@app/domains/lib/errors";

import { TRotateAtUtc } from "./rotation-schedule";

type TScheduleRequest = { rotationInterval?: number; rotateAtUtc?: TRotateAtUtc };

export type TRotationChangeRequest = {
  hasNewCredentials: boolean;
  isAutoRotationEnabled?: boolean;
  rotation?: TScheduleRequest;
  existingRotation: { rotationInterval: number; rotateAtUtc: TRotateAtUtc } | null;
};

export type TRotationChange =
  | { kind: "none" }
  | { kind: "pause" }
  | { kind: "resume"; schedule: TScheduleRequest }
  | { kind: "reschedule"; schedule: TScheduleRequest }
  | { kind: "create"; rotationInterval: number; rotateAtUtc: TRotateAtUtc };

/** What a connection update does to its rotation, decided after the connection itself is saved. */
export const planRotationChange = ({
  hasNewCredentials,
  isAutoRotationEnabled,
  rotation,
  existingRotation
}: TRotationChangeRequest): TRotationChange => {
  if (isAutoRotationEnabled === false) {
    // New credentials already paused it before the save.
    return !hasNewCredentials && existingRotation ? { kind: "pause" } : { kind: "none" };
  }

  // New credentials paused the rotation before the save, so it restarts on the requested or previous schedule.
  if (hasNewCredentials && existingRotation) {
    return {
      kind: "resume",
      schedule: {
        rotationInterval: rotation?.rotationInterval ?? existingRotation.rotationInterval,
        rotateAtUtc: rotation?.rotateAtUtc ?? existingRotation.rotateAtUtc
      }
    };
  }

  if (existingRotation && isAutoRotationEnabled === true) return { kind: "resume", schedule: { ...rotation } };

  if (!existingRotation && isAutoRotationEnabled && rotation) {
    if (!rotation.rotationInterval || !rotation.rotateAtUtc) {
      throw new RuleViolationError({ message: "Rotation interval and schedule are required when enabling rotation" });
    }
    return { kind: "create", rotationInterval: rotation.rotationInterval, rotateAtUtc: rotation.rotateAtUtc };
  }

  if (existingRotation && rotation) return { kind: "reschedule", schedule: { ...rotation } };

  return { kind: "none" };
};

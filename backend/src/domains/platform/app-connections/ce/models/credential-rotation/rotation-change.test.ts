import { describe, expect, test } from "vitest";

import { planRotationChange } from "./rotation-change";

const EXISTING = { rotationInterval: 7, rotateAtUtc: { hours: 3, minutes: 0 } };

describe("planRotationChange", () => {
  test("pauses a rotation the request turns off", () => {
    expect(
      planRotationChange({ hasNewCredentials: false, isAutoRotationEnabled: false, existingRotation: EXISTING })
    ).toEqual({ kind: "pause" });
  });

  test("leaves a rotation turned off alongside new credentials, which already paused it", () => {
    expect(
      planRotationChange({ hasNewCredentials: true, isAutoRotationEnabled: false, existingRotation: EXISTING })
    ).toEqual({ kind: "none" });
  });

  test("does nothing when turning off a connection that has no rotation", () => {
    expect(
      planRotationChange({
        hasNewCredentials: false,
        isAutoRotationEnabled: false,
        rotation: { rotationInterval: 14 },
        existingRotation: null
      })
    ).toEqual({ kind: "none" });
  });

  test("restarts a rotation after new credentials, on the requested or previous schedule", () => {
    expect(planRotationChange({ hasNewCredentials: true, existingRotation: EXISTING })).toEqual({
      kind: "resume",
      schedule: EXISTING
    });
    expect(
      planRotationChange({ hasNewCredentials: true, rotation: { rotationInterval: 14 }, existingRotation: EXISTING })
    ).toEqual({ kind: "resume", schedule: { rotationInterval: 14, rotateAtUtc: EXISTING.rotateAtUtc } });
  });

  test("resumes a rotation the request turns on, with only the schedule it sends", () => {
    expect(
      planRotationChange({
        hasNewCredentials: false,
        isAutoRotationEnabled: true,
        rotation: { rotationInterval: 14 },
        existingRotation: EXISTING
      })
    ).toEqual({ kind: "resume", schedule: { rotationInterval: 14 } });
    expect(
      planRotationChange({ hasNewCredentials: false, isAutoRotationEnabled: true, existingRotation: EXISTING })
    ).toEqual({ kind: "resume", schedule: {} });
  });

  test("creates a rotation the request turns on for a connection that has none", () => {
    expect(
      planRotationChange({
        hasNewCredentials: true,
        isAutoRotationEnabled: true,
        rotation: EXISTING,
        existingRotation: null
      })
    ).toEqual({ kind: "create", ...EXISTING });
  });

  test("refuses to create a rotation without both the interval and the time", () => {
    expect(() =>
      planRotationChange({
        hasNewCredentials: false,
        isAutoRotationEnabled: true,
        rotation: { rotationInterval: 7 },
        existingRotation: null
      })
    ).toThrow("Rotation interval and schedule are required when enabling rotation");
  });

  test("does nothing when turning on a connection without saying how to rotate", () => {
    expect(
      planRotationChange({ hasNewCredentials: false, isAutoRotationEnabled: true, existingRotation: null })
    ).toEqual({ kind: "none" });
  });

  test("reschedules a rotation when the request sends only a schedule", () => {
    expect(
      planRotationChange({ hasNewCredentials: false, rotation: { rotationInterval: 14 }, existingRotation: EXISTING })
    ).toEqual({ kind: "reschedule", schedule: { rotationInterval: 14 } });
  });

  test("does nothing when the request says nothing about rotation", () => {
    expect(planRotationChange({ hasNewCredentials: false, existingRotation: EXISTING })).toEqual({ kind: "none" });
    expect(planRotationChange({ hasNewCredentials: true, existingRotation: null })).toEqual({ kind: "none" });
  });
});

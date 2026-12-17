import { describe, expect, test } from "vitest";

import { RotationSchedule } from "./rotation-schedule";

const PRODUCTION = { isDevelopmentMode: false, isTestMode: false };
const DEVELOPMENT = { isDevelopmentMode: true, isTestMode: false };

describe("RotationSchedule", () => {
  describe("in production, counting days", () => {
    const schedule = RotationSchedule.of(7, { hours: 3, minutes: 0 });

    test("runs the interval after the last rotation, at the slot", () => {
      expect(schedule.nextRunAfter(new Date("2026-12-10T05:00:00Z"), false, PRODUCTION)).toEqual(
        new Date("2026-12-17T03:00:00Z")
      );
    });

    test("a manual rotation after the slot skips a day", () => {
      expect(schedule.nextRunAfter(new Date("2026-12-10T05:00:00Z"), true, PRODUCTION)).toEqual(
        new Date("2026-12-18T03:00:00Z")
      );
    });

    test("a manual rotation before the slot does not", () => {
      expect(schedule.nextRunAfter(new Date("2026-12-10T02:59:00Z"), true, PRODUCTION)).toEqual(
        new Date("2026-12-17T03:00:00Z")
      );
    });

    test("the next slot is tomorrow's", () => {
      expect(RotationSchedule.nextSlot(new Date("2026-12-10T23:00:00Z"), PRODUCTION, { hours: 3, minutes: 0 })).toEqual(
        new Date("2026-12-11T03:00:00Z")
      );
    });
  });

  describe("in development, counting minutes with the slot's minutes as the second", () => {
    const schedule = RotationSchedule.of(5, { hours: 0, minutes: 30 });

    test("runs the interval after the last rotation, at the slot's second", () => {
      expect(schedule.nextRunAfter(new Date("2026-12-10T10:00:45Z"), false, DEVELOPMENT)).toEqual(
        new Date("2026-12-10T10:05:30Z")
      );
    });

    test("a manual rotation after the slot's second skips a minute", () => {
      expect(schedule.nextRunAfter(new Date("2026-12-10T10:00:45Z"), true, DEVELOPMENT)).toEqual(
        new Date("2026-12-10T10:06:30Z")
      );
    });

    test("the next slot is the next minute's", () => {
      expect(
        RotationSchedule.nextSlot(new Date("2026-12-10T10:00:45Z"), DEVELOPMENT, { hours: 0, minutes: 30 })
      ).toEqual(new Date("2026-12-10T10:01:30Z"));
    });

    test("tests push the next slot a year out", () => {
      expect(
        RotationSchedule.nextSlot(new Date("2026-12-10T10:00:00Z"), { isDevelopmentMode: true, isTestMode: true })
      ).toEqual(new Date("2027-12-10T10:00:00Z"));
    });
  });

  test("refuses an interval or a time of day out of range", () => {
    expect(() => RotationSchedule.of(0, { hours: 0, minutes: 0 })).toThrow("Rotation interval must be");
    expect(() => RotationSchedule.of(366, { hours: 0, minutes: 0 })).toThrow("Rotation interval must be");
    expect(() => RotationSchedule.of(1.5, { hours: 0, minutes: 0 })).toThrow("Rotation interval must be");
    expect(() => RotationSchedule.of(7, { hours: 24, minutes: 0 })).toThrow("Rotation time must be");
    expect(() => RotationSchedule.of(7, { hours: 0, minutes: 60 })).toThrow("Rotation time must be");
    expect(() => RotationSchedule.of(7, { hours: 0, minutes: 0 }).with({ rotationInterval: 400 })).toThrow(
      "Rotation interval must be"
    );
  });

  test("reads a stored time of day, or null when it isn't one", () => {
    expect(RotationSchedule.parseRotateAtUtc({ hours: 23, minutes: 59 })).toEqual({ hours: 23, minutes: 59 });
    expect(RotationSchedule.parseRotateAtUtc({ hours: 3 })).toBeNull();
    expect(RotationSchedule.parseRotateAtUtc("03:00")).toBeNull();
    expect(RotationSchedule.parseRotateAtUtc(null)).toBeNull();
  });

  test("with keeps what a change leaves out", () => {
    const changed = RotationSchedule.of(7, { hours: 3, minutes: 0 }).with({ rotationInterval: 14 });
    expect(changed.interval).toBe(14);
    expect(changed.rotateAtUtc).toEqual({ hours: 3, minutes: 0 });
  });
});

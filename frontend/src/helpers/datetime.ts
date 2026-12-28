import { format } from "date-fns";
import ms from "ms";

export enum Timezone {
  Local = "local",
  UTC = "UTC"
}

export const formatDateTime = ({
  timezone,
  timestamp,
  dateFormat = "MMM do yyyy, hh:mm a"
}: {
  timestamp: string | Date;
  timezone?: Timezone;
  dateFormat?: string;
}) => {
  const date = new Date(timestamp);

  if (timezone === Timezone.UTC) {
    const utcDate = new Date(date.getTime() + date.getTimezoneOffset() * 60000);
    return `${format(utcDate, dateFormat)}`;
  }
  return format(date, dateFormat);
};

export const parseDurationMs = (duration?: string | null): number | null => {
  if (!duration) return null;
  try {
    const parsed = ms(duration);
    return typeof parsed === "number" && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
};

export const capDurationOptions = <T extends { value: string }>(
  presets: T[],
  maxMs: number,
  capOption: T
): T[] => {
  const withinMax = presets.filter((option) => {
    const optionMs = parseDurationMs(option.value);
    return optionMs !== null && optionMs <= maxMs;
  });
  if (withinMax.some((option) => parseDurationMs(option.value) === maxMs)) return withinMax;
  return [...withinMax, capOption];
};

export const SECONDS_PER_DAY = 86400;

// Helper function to convert seconds to value and unit
export const getObjectFromSeconds = (
  totalSeconds: number,
  activeUnits?: Array<"s" | "m" | "h" | "d" | "w" | "y">
): { value: number; unit: "s" | "m" | "h" | "d" | "w" | "y" } => {
  const SECONDS_IN_MINUTE = 60;
  const SECONDS_IN_HOUR = SECONDS_IN_MINUTE * 60;
  const SECONDS_IN_DAY = SECONDS_IN_HOUR * 24;
  const SECONDS_IN_WEEK = SECONDS_IN_DAY * 7;
  const SECONDS_IN_YEAR = SECONDS_IN_DAY * 365;

  const activeUnitsSet = activeUnits ? new Set(activeUnits) : null;

  const isUnitActive = (unit: "s" | "m" | "h" | "d" | "w" | "y"): boolean => {
    return activeUnitsSet ? activeUnitsSet.has(unit) : true;
  };

  if (
    isUnitActive("y") &&
    totalSeconds >= SECONDS_IN_YEAR &&
    totalSeconds % SECONDS_IN_YEAR === 0
  ) {
    return { value: totalSeconds / SECONDS_IN_YEAR, unit: "y" };
  }

  if (
    isUnitActive("w") &&
    totalSeconds >= SECONDS_IN_WEEK &&
    totalSeconds % SECONDS_IN_WEEK === 0
  ) {
    return { value: totalSeconds / SECONDS_IN_WEEK, unit: "w" };
  }

  if (isUnitActive("d") && totalSeconds >= SECONDS_IN_DAY && totalSeconds % SECONDS_IN_DAY === 0) {
    return { value: totalSeconds / SECONDS_IN_DAY, unit: "d" };
  }

  if (
    isUnitActive("h") &&
    totalSeconds >= SECONDS_IN_HOUR &&
    totalSeconds % SECONDS_IN_HOUR === 0
  ) {
    return { value: totalSeconds / SECONDS_IN_HOUR, unit: "h" };
  }

  if (
    isUnitActive("m") &&
    totalSeconds >= SECONDS_IN_MINUTE &&
    totalSeconds % SECONDS_IN_MINUTE === 0
  ) {
    return { value: totalSeconds / SECONDS_IN_MINUTE, unit: "m" };
  }

  return {
    value: totalSeconds,
    unit: "s"
  };
};

const DURATION_UNITS = [
  { seconds: 86_400, suffix: "d", name: "day" },
  { seconds: 3600, suffix: "h", name: "hour" },
  { seconds: 60, suffix: "m", name: "minute" },
  { seconds: 1, suffix: "s", name: "second" }
];

// Uses the largest unit that divides the value exactly, so 5400 reads "90 minutes", not "2 hours".
export const describeDurationSeconds = (seconds: number) => {
  const unit =
    DURATION_UNITS.find((u) => seconds !== 0 && seconds % u.seconds === 0) ?? DURATION_UNITS[3];
  const amount = seconds / unit.seconds;
  return {
    value: `${amount}${unit.suffix}`,
    label: `${amount} ${unit.name}${amount === 1 ? "" : "s"}`
  };
};

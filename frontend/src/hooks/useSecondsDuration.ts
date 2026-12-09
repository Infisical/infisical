import { useState } from "react";
import ms from "ms";

import { getObjectFromSeconds } from "@app/helpers/datetime";

export type SecondsDurationUnit = "s" | "m" | "h" | "d";

type Draft = { amount: string; unit: SecondsDurationUnit };

export const SECONDS_DURATION_UNIT_OPTIONS: { value: SecondsDurationUnit; label: string }[] = [
  { value: "s", label: "Seconds" },
  { value: "m", label: "Minutes" },
  { value: "h", label: "Hours" },
  { value: "d", label: "Days" }
];

export const splitSeconds = (seconds: string, emptyUnit: SecondsDurationUnit): Draft => {
  if (seconds === "") return { amount: "", unit: emptyUnit };
  // 0 has no largest unit, and falling back to seconds would make a typed "1" mean 1 second.
  if (Number(seconds) === 0) return { amount: "0", unit: emptyUnit };
  const { value, unit } = getObjectFromSeconds(Number(seconds), ["s", "m", "h", "d"]);
  return { amount: String(value), unit: unit as SecondsDurationUnit };
};

export const joinSeconds = ({ amount, unit }: Draft): string => {
  if (!/^\d+$/.test(amount)) return amount;
  return String(ms(`${amount}${unit}`) / 1000);
};

/**
 * Lets a form keep a duration as a seconds string while the user edits it as an amount and a
 * unit. The unit lives here because seconds alone cannot say which one the user picked.
 */
export const useSecondsDuration = (
  seconds: string,
  onSecondsChange: (seconds: string) => void,
  defaultUnit: SecondsDurationUnit = "d"
) => {
  const [draft, setDraft] = useState(() => splitSeconds(seconds, defaultUnit));
  const [ownSeconds, setOwnSeconds] = useState(seconds);

  if (seconds !== ownSeconds) {
    setOwnSeconds(seconds);
    setDraft(splitSeconds(seconds, draft.unit));
  }

  const setDuration = (next: Draft) => {
    const nextSeconds = joinSeconds(next);
    setDraft(next);
    setOwnSeconds(nextSeconds);
    onSecondsChange(nextSeconds);
  };

  return { amount: draft.amount, unit: draft.unit, setDuration };
};

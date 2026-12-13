import ms from "ms";

import { describeDurationSeconds } from "@app/helpers/datetime";

// Renders a stored duration (e.g. "3600000ms" from the CLI or "1h" from the dashboard) in a
// human-readable form, falling back to the raw value if it can't be parsed.
export const formatDuration = (duration?: string) => {
  if (!duration) return "-";
  const parsed = ms(duration);
  if (typeof parsed !== "number") return duration;
  if (parsed > 0 && parsed % 1000 === 0) return describeDurationSeconds(parsed / 1000).label;
  return ms(parsed, { long: true });
};

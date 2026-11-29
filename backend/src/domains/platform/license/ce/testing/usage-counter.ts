import { Meter } from "../models/meter";
import { TUsageCounter, TUsageCounters } from "../services/dependencies";

export const usageCounter = (counters: Partial<TUsageCounters>, meter: Meter): TUsageCounter => {
  const counter = Object.values(counters).find((c) => c?.meter === meter);
  if (!counter) throw new Error(`No usage counter was built for '${meter.key}'`);
  return counter;
};

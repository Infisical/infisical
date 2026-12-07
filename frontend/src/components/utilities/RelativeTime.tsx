import { useSyncExternalStore } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import { formatDateTime, Timezone } from "@app/helpers/datetime";
import { timeAgo } from "@app/lib/fn/date";

const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      listeners.forEach((notify) => notify());
    }, 30_000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
};

const getNow = () => now;

type Props = {
  date: string | Date;
  timezone?: Timezone;
};

export const RelativeTime = ({ date, timezone }: Props) => {
  const current = useSyncExternalStore(subscribe, getNow);
  const value = new Date(date);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time dateTime={value.toISOString()} className="w-fit cursor-help" tabIndex={0}>
          {timeAgo(value, new Date(current))}
        </time>
      </TooltipTrigger>
      <TooltipContent>{formatDateTime({ timestamp: value, timezone })}</TooltipContent>
    </Tooltip>
  );
};

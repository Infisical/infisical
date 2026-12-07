import { useSyncExternalStore } from "react";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import { timeAgo } from "@app/lib/fn/date";

import { formatDateTime } from "../access/roles";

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

export const RelativeTime = ({ date }: { date: string | Date }) => {
  const current = useSyncExternalStore(subscribe, getNow);
  const value = new Date(date);
  return (
    <Tooltip content={formatDateTime(value)}>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard users need focus to open the exact-time tooltip */}
      <time dateTime={value.toISOString()} className="w-fit cursor-help" tabIndex={0}>
        {timeAgo(value, new Date(current))}
      </time>
    </Tooltip>
  );
};

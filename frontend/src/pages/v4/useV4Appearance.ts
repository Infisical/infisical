import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";
import type { Corners, CursorMode } from "@infisical/cipher/scope";

export type V4Appearance = { corners: Corners; cursor: CursorMode };

const KEY = "v4-appearance";
const DEFAULTS: V4Appearance = { corners: "square", cursor: "links" };
const listeners = new Set<() => void>();
let activeUserId: string | null = null;

const notify = () => listeners.forEach((listener) => listener());

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
};

const readRaw = () => {
  try {
    return window.localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
};

const parse = (raw: string): Record<string, Partial<V4Appearance>> => {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, Partial<V4Appearance>>)
      : {};
  } catch {
    return {};
  }
};

const resolve = (stored: Partial<V4Appearance> | undefined): V4Appearance => ({
  corners: stored?.corners === "round" ? "round" : DEFAULTS.corners,
  cursor: stored?.cursor === "controls" ? "controls" : DEFAULTS.cursor
});

const readSnapshot = () => `${activeUserId ?? ""}\n${readRaw()}`;

const useSnapshot = () => {
  const snapshot = useSyncExternalStore(subscribe, readSnapshot, () => "");
  const split = snapshot.indexOf("\n");
  const userId = split > 0 ? snapshot.slice(0, split) : null;
  return { userId, all: parse(split >= 0 ? snapshot.slice(split + 1) : "") };
};

// Appearance belongs to the signed-in user on this browser. Layouts that establish a session
// register its user while mounted, so signed-out and public pages fall back to the defaults.
export const useV4AppearanceUser = (userId: string) => {
  useLayoutEffect(() => {
    activeUserId = userId;
    notify();
    return () => {
      if (activeUserId !== userId) return;
      activeUserId = null;
      notify();
    };
  }, [userId]);
};

export const useV4Appearance = (): V4Appearance => {
  const { userId, all } = useSnapshot();
  return userId ? resolve(all[userId]) : DEFAULTS;
};

export const useV4AppearanceChoice = () => {
  const { userId, all } = useSnapshot();
  const value = userId ? resolve(all[userId]) : DEFAULTS;
  const set = useCallback(
    (patch: Partial<V4Appearance>) => {
      if (!userId) return;
      const current = parse(readRaw());
      const next = { ...resolve(current[userId]), ...patch };
      try {
        window.localStorage.setItem(KEY, JSON.stringify({ ...current, [userId]: next }));
      } catch {
        return;
      }
      notify();
    },
    [userId]
  );
  return { value, set };
};

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "./userTablePreferences";

describe("userTablePreferences", () => {
  const store = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    }
  };

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", mockLocalStorage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the saved preference when stored shape is valid", () => {
    store.set("userTablePreferences", JSON.stringify({ userSessionsTable: { perPage: 25 } }));

    expect(getUserTablePreference("userSessionsTable", PreferenceKey.PerPage, 10)).toBe(25);
  });

  it.each([
    ["null table entry", JSON.stringify({ userSessionsTable: null })],
    ["primitive table entry", JSON.stringify({ userSessionsTable: "invalid" })],
    ["number table entry", JSON.stringify({ userSessionsTable: 42 })],
    ["array table entry", JSON.stringify({ userSessionsTable: [10] })],
    ["null root value", "null"],
    ["array root value", "[]"],
    ["primitive root value", '"invalid"'],
    ["invalid json", "{not-json"]
  ])("returns default value without throwing for %s", (_label, raw) => {
    store.set("userTablePreferences", raw);

    expect(getUserTablePreference("userSessionsTable", PreferenceKey.PerPage, 10)).toBe(10);
  });

  it("ignores inherited prototype keys", () => {
    store.set("userTablePreferences", JSON.stringify({}));

    expect(getUserTablePreference("toString", PreferenceKey.PerPage, 10)).toBe(10);
  });

  it("overwrites malformed table entry when setting a preference", () => {
    store.set("userTablePreferences", JSON.stringify({ userSessionsTable: null }));

    setUserTablePreference("userSessionsTable", PreferenceKey.PerPage, 50);

    expect(getUserTablePreference("userSessionsTable", PreferenceKey.PerPage, 10)).toBe(50);
  });

  it("overwrites malformed root value when setting a preference", () => {
    store.set("userTablePreferences", "null");

    setUserTablePreference("userSessionsTable", PreferenceKey.PerPage, 20);

    expect(getUserTablePreference("userSessionsTable", PreferenceKey.PerPage, 10)).toBe(20);
  });
});

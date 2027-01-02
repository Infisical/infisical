// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isMissingResource, listState } from "./load-failed";

const refusal = (status?: number) =>
  new AxiosError(
    "Request failed",
    status ? "ERR_BAD_REQUEST" : "ERR_NETWORK",
    undefined,
    undefined,
    status
      ? ({
          data: { message: "refused" },
          status,
          statusText: "",
          headers: {},
          config: { headers: new AxiosHeaders() }
        } as AxiosResponse)
      : undefined
  );

describe("isMissingResource", () => {
  it("treats a 404 or a 403 as a record the viewer can't open", () => {
    expect(isMissingResource(refusal(404))).toBe(true);
    expect(isMissingResource(refusal(403))).toBe(true);
  });

  it("treats a network or server failure as a load error to retry", () => {
    expect(isMissingResource(refusal())).toBe(false);
    expect(isMissingResource(refusal(500))).toBe(false);
    expect(isMissingResource(refusal(502))).toBe(false);
  });
});

describe("listState", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    React.act(() => root.unmount());
    host.remove();
  });

  const query = (error: unknown, isPending = false) => ({
    isPending,
    isFetching: false,
    error,
    refetch: vi.fn(async () => ({ error }))
  });
  const options = { failedTitle: "Couldn't load things", empty: <p>No things yet</p> };

  it("shows a failed load's server message and retries it instead of the empty state", () => {
    const failed = query(refusal(500));
    const state = listState(failed, options);
    expect(state.loading).toBe(false);
    React.act(() => root.render(state.empty));
    expect(host.textContent).toContain("Couldn't load things");
    expect(host.textContent).toContain("refused");
    expect(host.textContent).not.toContain("No things yet");
    const retry = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again"
    );
    React.act(() => retry!.click());
    expect(failed.refetch).toHaveBeenCalledTimes(1);
  });

  it("shows the failure rather than a spinner whenever the query has an error", () => {
    expect(listState(query(refusal(500), true), options).loading).toBe(false);
    expect(listState(query(null, true), options).loading).toBe(true);
  });

  it("keeps the list's own empty state when the load succeeded", () => {
    React.act(() => root.render(listState(query(null), options).empty));
    expect(host.textContent).toBe("No things yet");
  });
});

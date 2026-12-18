import axios, { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { getAuthToken, setAuthToken } from "../reactQuery";
import { fetchAuthToken } from "./refresh";

vi.mock("../reactQuery", () => {
  let token = "";
  return {
    getAuthToken: () => token,
    setAuthToken: (value: string) => {
      token = value;
    }
  };
});

vi.mock("axios", async (importOriginal) => {
  const actual = await importOriginal<typeof import("axios")>();
  return { ...actual, default: { ...actual.default, post: vi.fn() } };
});

const post = vi.mocked(axios.post);

// An unsigned JWT is enough here: fetchAuthToken only decodes it
const encode = (value: object) => btoa(JSON.stringify(value));
const jwt = (exp: number) =>
  `${encode({ alg: "none" })}.${encode({ organizationId: "org-1", exp })}.`;

const nowInSeconds = () => Math.floor(Date.now() / 1000);

const unauthorized = () =>
  new AxiosError("Request failed", undefined, undefined, undefined, {
    status: 401,
    statusText: "Unauthorized",
    data: {},
    headers: {},
    config: { headers: new AxiosHeaders() }
  });

describe("fetchAuthToken", () => {
  beforeEach(() => {
    setAuthToken("");
    post.mockReset();
  });

  afterEach(() => {
    setAuthToken("");
  });

  test("clears the in-memory token when the refresh fails", async () => {
    setAuthToken(jwt(nowInSeconds() - 60));
    post.mockRejectedValueOnce(unauthorized());

    await expect(fetchAuthToken()).rejects.toBeInstanceOf(AxiosError);
    expect(getAuthToken()).toBe("");
  });

  test("revalidates against the server after a failed refresh", async () => {
    setAuthToken(jwt(nowInSeconds() - 60));
    post.mockRejectedValueOnce(unauthorized());
    await expect(fetchAuthToken()).rejects.toBeInstanceOf(AxiosError);

    const fresh = jwt(nowInSeconds() + 900);
    post.mockResolvedValueOnce({ data: { token: fresh, organizationId: "org-1" } });

    await expect(fetchAuthToken()).resolves.toMatchObject({ token: fresh });
    expect(post).toHaveBeenCalledTimes(2);
    expect(getAuthToken()).toBe(fresh);
  });

  test("keeps a newer token another tab supplied while the refresh was pending", async () => {
    setAuthToken(jwt(nowInSeconds() - 60));
    let rejectRefresh: (error: unknown) => void = () => {};
    post.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectRefresh = reject;
      })
    );

    const pending = fetchAuthToken();
    const fromOtherTab = jwt(nowInSeconds() + 900);
    setAuthToken(fromOtherTab);
    rejectRefresh(new AxiosError("Network Error"));

    await expect(pending).rejects.toBeInstanceOf(AxiosError);
    expect(getAuthToken()).toBe(fromOtherTab);
  });

  test("reuses a valid in-memory token without calling the server", async () => {
    const valid = jwt(nowInSeconds() + 900);
    setAuthToken(valid);

    await expect(fetchAuthToken()).resolves.toMatchObject({
      token: valid,
      organizationId: "org-1"
    });
    expect(post).not.toHaveBeenCalled();
  });
});

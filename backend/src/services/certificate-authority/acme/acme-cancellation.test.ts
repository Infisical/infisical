import acme from "acme-client";
import type { InternalAxiosRequestConfig } from "axios";
import { describe, expect, test, vi } from "vitest";

import { runWithAcmeCancellation } from "./acme-cancellation";

vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

type TAcmeRequestConfig = InternalAxiosRequestConfig & { retryAttempt?: number };

const sentConfig = async () => {
  let captured: TAcmeRequestConfig | undefined;
  await acme.axios.request({
    url: "https://acme.example.com/directory",
    adapter: async (config) => {
      captured = config;
      return { data: {}, status: 200, statusText: "OK", headers: {}, config };
    }
  });
  return captured;
};

describe("runWithAcmeCancellation", () => {
  test("leaves acme-client's own retries on inside it, so a revocation still retries a busy CA in place", async () => {
    const config = await runWithAcmeCancellation(new AbortController().signal, sentConfig);

    expect(config?.retryAttempt).toBeUndefined();
  });

  test("leaves acme-client's own retries on for requests made outside it", async () => {
    await runWithAcmeCancellation(new AbortController().signal, sentConfig);

    const config = await sentConfig();

    expect(config?.retryAttempt).toBeUndefined();
  });
});

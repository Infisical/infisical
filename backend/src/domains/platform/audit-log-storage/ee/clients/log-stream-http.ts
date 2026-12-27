import type { AxiosRequestConfig, RawAxiosRequestHeaders } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { safeRequest } from "@app/lib/validator";

// Test sends and single events must be fast: a slow destination would hold up the crowded delivery queue.
export const AUDIT_LOG_STREAM_TIMEOUT = 5 * 1000;

// A batch carries many events to a remote intake, so it gets more headroom than a single event.
export const AUDIT_LOG_STREAM_BATCH_TIMEOUT = 30 * 1000;

// The host of a destination URL, for audit events, or "" when it doesn't parse.
export const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

// Posts to a log stream destination, refusing internal addresses unless the instance allows them.
export class LogStreamHttp {
  constructor(private readonly allowInternalIp: boolean) {}

  async post(
    url: string,
    body: unknown,
    {
      headers,
      timeout,
      transformRequest
    }: {
      headers: RawAxiosRequestHeaders;
      timeout: number;
      transformRequest?: AxiosRequestConfig["transformRequest"];
    }
  ): Promise<void> {
    await safeRequest.post(url, body, {
      headers,
      timeout,
      allowPrivateIps: this.allowInternalIp,
      ...(transformRequest && { transformRequest })
    });
  }

  // A test send the destination refuses or can't be reached for is the caller's to fix, so it is a bad request.
  async testSend(destinationName: string, url: string, body: unknown, headers: RawAxiosRequestHeaders): Promise<void> {
    try {
      await this.post(url, body, { headers, timeout: AUDIT_LOG_STREAM_TIMEOUT });
    } catch (error) {
      throw new RuleViolationError({
        message: `Failed to connect with ${destinationName}: ${(error as Error)?.message}`,
        cause: error
      });
    }
  }
}

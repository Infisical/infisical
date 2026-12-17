import { AxiosError, AxiosResponse } from "axios";
import { describe, expect, test } from "vitest";

import { incidentIoErrorMessage } from "./errors";

const upstreamError = (status: number) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, { status } as AxiosResponse);

describe("incidentIoErrorMessage", () => {
  test("names the credential problem instead of the status code", () => {
    expect(incidentIoErrorMessage(upstreamError(401))).toBe("incident.io rejected the connection's API key");
    expect(incidentIoErrorMessage(upstreamError(403))).toContain("View on-call resources");
  });
});

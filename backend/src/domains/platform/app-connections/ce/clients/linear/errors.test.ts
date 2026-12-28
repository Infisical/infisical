import { AxiosError, AxiosHeaders } from "axios";

import { LinearGraphqlError, linearErrorMessage } from "./errors";

const axiosError = (status: number | null, data?: unknown, code?: string) => {
  const error = new AxiosError("Request failed", code);
  if (status) {
    error.response = { status, data, statusText: "", headers: {}, config: { headers: new AxiosHeaders() } };
  }
  return error;
};

describe("linearErrorMessage", () => {
  test("maps Linear's error codes and hides unmapped error text", () => {
    expect(linearErrorMessage(new LinearGraphqlError({ message: "x", extensions: { code: "FORBIDDEN" } }))).toBe(
      "The connection's Linear API key doesn't have permission for this"
    );
    expect(linearErrorMessage(new LinearGraphqlError({ message: "x", extensions: { code: "RATELIMITED" } }))).toBe(
      "Linear is rate limiting the connection's API key"
    );
    expect(
      linearErrorMessage(new LinearGraphqlError({ message: "internal stack", extensions: { code: "INTERNAL" } }))
    ).toBe("Linear returned an error (INTERNAL)");
  });

  test("maps transport failures", () => {
    expect(linearErrorMessage(axiosError(null, undefined, "ECONNABORTED"))).toBe(
      "Linear did not respond within 15 seconds"
    );
    expect(linearErrorMessage(axiosError(null, undefined, "ERR_CANCELED"))).toBe(
      "The check ran out of time before Linear answered"
    );
    expect(linearErrorMessage(axiosError(401))).toBe("Linear rejected the connection's API key");
    expect(linearErrorMessage(axiosError(503))).toBe("Linear responded with status 503");
    expect(linearErrorMessage(new Error("boom"))).toBe("Couldn't reach Linear");
  });
});

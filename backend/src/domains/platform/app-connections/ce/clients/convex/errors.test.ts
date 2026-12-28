import { AxiosError } from "axios";
import { describe, expect, it } from "vitest";

import { convexErrorMessage } from "./errors";

describe("convexErrorMessage", () => {
  const axiosError = (data: unknown, status = 502) => {
    const error = new AxiosError(`Request failed with status code ${status}`);
    error.response = { status, data, statusText: "", headers: {}, config: { headers: {} as never } };
    return error;
  };

  it("uses Convex's message and ignores bodies that are not Convex errors", () => {
    expect(convexErrorMessage(axiosError({ code: "BadName", message: "Name is invalid" }))).toBe("Name is invalid");
    expect(convexErrorMessage(axiosError("<html>Bad gateway</html>"))).toBe("Request failed with status code 502");
  });

  it("explains a bare 401 or 403 instead of echoing the status line", () => {
    expect(convexErrorMessage(axiosError("", 401))).toBe(
      "Convex rejected the access token (401). Check that the token is valid and has not been revoked or expired."
    );
    expect(convexErrorMessage(axiosError(undefined, 403))).toBe(
      "The access token cannot access this Convex team or deployment (403). Check that the token's owner is a member with access to it."
    );
    expect(convexErrorMessage(axiosError({ message: "Token expired" }, 401))).toBe("Token expired");
  });
});

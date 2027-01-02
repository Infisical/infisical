import { AxiosError, AxiosHeaders, AxiosResponse } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
// eslint-disable-next-line no-restricted-imports -- the gateway proxy throws this class
import { BadRequestError } from "@app/lib/errors";

import { toChefError } from "./errors";

const chefResponseError = (status: number, data: unknown) =>
  new AxiosError(`Request failed with status code ${status}`, AxiosError.ERR_BAD_REQUEST, undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data
  } as AxiosResponse);

describe("toChefError", () => {
  test("names the reason Chef gives in its error body", () => {
    const error = toChefError(
      chefResponseError(403, { error: ["missing create permission"] }),
      "create Chef data bag item",
      "Unable to create Chef data bag item"
    );

    expect(error.message).toBe("Failed to create Chef data bag item: missing create permission");
  });

  test("joins every reason Chef lists", () => {
    const error = toChefError(
      chefResponseError(400, { error: ["Field 'id' missing", "Field 'raw_data' invalid"] }),
      "create Chef data bag item",
      "Unable to create Chef data bag item"
    );

    expect(error.message).toBe("Failed to create Chef data bag item: Field 'id' missing; Field 'raw_data' invalid");
  });

  test("reads a reason Chef sends as a single string", () => {
    const error = toChefError(
      chefResponseError(401, { error: "Failed to authenticate as 'deploy'. Synchronize the clock on your host." }),
      "validate Chef credentials",
      "Unable to validate Chef connection: verify credentials"
    );

    expect(error.message).toBe(
      "Failed to validate Chef credentials: Failed to authenticate as 'deploy'. Synchronize the clock on your host."
    );
  });

  test("falls back to the status line when the body has no reason", () => {
    const error = toChefError(
      chefResponseError(502, "<html>Bad Gateway</html>"),
      "list Chef data bags",
      "Unable to list Chef data bags"
    );

    expect(error.message).toBe("Failed to list Chef data bags: Request failed with status code 502");
  });

  test("names the reason Chef gives when the request went through a gateway", () => {
    const requestError = chefResponseError(403, { error: ["missing create permission"] });
    const error = toChefError(
      new BadRequestError({ message: requestError.message, error: requestError }),
      "create Chef data bag item",
      "Unable to create Chef data bag item"
    );

    expect(error.message).toBe("Failed to create Chef data bag item: missing create permission");
  });

  test("keeps the message of an error that carries no response", () => {
    const error = toChefError(
      new RuleViolationError({ message: "Gateway connection failed" }),
      "list Chef data bags",
      "Unable to list Chef data bags"
    );

    expect(error.message).toBe("Failed to list Chef data bags: Gateway connection failed");
  });

  test("uses the fallback for any other error", () => {
    const error = toChefError(new Error("boom"), "list Chef data bags", "Unable to list Chef data bags");

    expect(error.message).toBe("Unable to list Chef data bags");
  });
});

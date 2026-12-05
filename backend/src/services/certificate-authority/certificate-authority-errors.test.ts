import { BadRequestError, GatewayTransportError } from "@app/lib/errors";

import { isCaRequestNeverSent } from "./certificate-authority-errors";

describe("isCaRequestNeverSent", () => {
  test("a gateway transport error means the request never left", () => {
    expect(isCaRequestNeverSent(new GatewayTransportError({ message: "gateway down" }))).toBe(true);
  });

  test("a gateway transport error as the cause counts", () => {
    const error = new Error("wrapped", { cause: new GatewayTransportError({ message: "gateway down" }) });
    expect(isCaRequestNeverSent(error)).toBe(true);
  });

  test("ECONNREFUSED on the error counts", () => {
    expect(isCaRequestNeverSent(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toBe(true);
  });

  test("ECONNREFUSED on the cause counts", () => {
    const error = new Error("wrapped", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    expect(isCaRequestNeverSent(error)).toBe(true);
  });

  test("ENOTFOUND does not count", () => {
    expect(isCaRequestNeverSent(Object.assign(new Error("not found"), { code: "ENOTFOUND" }))).toBe(false);
  });

  test("ECONNRESET does not count because the request may have been sent", () => {
    expect(isCaRequestNeverSent(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(false);
  });

  test("a plain error does not count", () => {
    expect(isCaRequestNeverSent(new Error("boom"))).toBe(false);
    expect(isCaRequestNeverSent(new BadRequestError({ message: "bad" }))).toBe(false);
  });
});

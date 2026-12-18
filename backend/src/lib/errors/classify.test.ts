import { createMongoAbility, ForbiddenError } from "@casl/ability";
import { AxiosError } from "axios";

import {
  AuthenticationRefusedError,
  QuotaExceededError,
  RateLimitedError,
  StateConflictError
} from "@app/domains/lib/errors";
import { toHttpError } from "@app/server/lib/domain-errors";

import { classifyError } from "./classify";
import {
  BadRequestError,
  ClientClosedRequestError,
  ForbiddenRequestError,
  NotFoundError,
  RateLimitError,
  ServerBusyError,
  UnauthorizedError
} from "./index";

describe("classifyError", () => {
  test("maps known Infisical error classes to bounded labels", () => {
    expect(classifyError(new UnauthorizedError({ message: "x" }))).toBe("auth");
    expect(classifyError(new ForbiddenRequestError({ message: "x" }))).toBe("permission");
    expect(classifyError(new RateLimitError({ message: "x" }))).toBe("rate_limit");
    expect(classifyError(new ServerBusyError({ message: "x" }))).toBe("rate_limit");
    expect(classifyError(new NotFoundError({ message: "x" }))).toBe("not_found");
    expect(classifyError(new BadRequestError({ message: "x" }))).toBe("validation");
    expect(classifyError(new ClientClosedRequestError())).toBe("client_closed");
  });

  test("maps a domain state conflict to validation, a client-side refusal", () => {
    expect(classifyError(new StateConflictError({ message: "x" }))).toBe("validation");
  });

  test("maps a state conflict to validation after the HTTP boundary turned it into a ConflictError", () => {
    expect(classifyError(toHttpError(new StateConflictError({ message: "x" })))).toBe("validation");
  });

  test("maps a domain authentication refusal to auth, before and after the HTTP boundary", () => {
    expect(classifyError(new AuthenticationRefusedError({ message: "x" }))).toBe("auth");
    expect(classifyError(toHttpError(new AuthenticationRefusedError({ message: "x" })))).toBe("auth");
  });

  test("maps a domain quota exhaustion to rate_limit, before and after the HTTP boundary", () => {
    expect(classifyError(new QuotaExceededError({ message: "x" }))).toBe("rate_limit");
    expect(classifyError(toHttpError(new QuotaExceededError({ message: "x" })))).toBe("rate_limit");
  });

  test("maps a domain rate limit refusal to rate_limit, before and after the HTTP boundary", () => {
    expect(classifyError(new RateLimitedError({ message: "x" }))).toBe("rate_limit");
    expect(classifyError(toHttpError(new RateLimitedError({ message: "x" })))).toBe("rate_limit");
  });

  test("maps CASL ForbiddenError (thrown by permission checks) to permission, not unknown", () => {
    expect(classifyError(ForbiddenError.from(createMongoAbility([])))).toBe("permission");
  });

  test("classifies connection-level codes on raw Node errors (not just axios)", () => {
    expect(classifyError(Object.assign(new Error("boom"), { code: "ETIMEDOUT" }))).toBe("timeout");
    expect(classifyError(Object.assign(new Error("boom"), { code: "ECONNRESET" }))).toBe("network");
    expect(classifyError(Object.assign(new Error("boom"), { code: "ECONNREFUSED" }))).toBe("network");
  });

  test("does NOT treat a bare non-network code (e.g. fs ENOENT) as network", () => {
    expect(classifyError(Object.assign(new Error("no such file"), { code: "ENOENT" }))).toBe("unknown");
  });

  test("maps axios HTTP status codes to bounded labels", () => {
    const make = (status: number) => new AxiosError("http", undefined, undefined, undefined, { status } as never);
    expect(classifyError(make(429))).toBe("rate_limit");
    expect(classifyError(make(401))).toBe("auth");
    expect(classifyError(make(403))).toBe("auth");
    expect(classifyError(make(404))).toBe("not_found");
    expect(classifyError(make(400))).toBe("validation");
    expect(classifyError(make(502))).toBe("network");
  });

  test("falls back to message heuristics then unknown", () => {
    expect(classifyError(new Error("Connection timed out"))).toBe("timeout");
    expect(classifyError(new Error("network unreachable"))).toBe("network");
    expect(classifyError(new Error("something else entirely"))).toBe("unknown");
    expect(classifyError("a plain string")).toBe("unknown");
    expect(classifyError(undefined)).toBe("unknown");
  });
});

import Fastify, { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  OauthResourceUnavailableError,
  OauthTokenError,
  OauthTokenErrorCode
} from "@app/domains/platform/oauth-server/ce/module";

import { fastifyErrHandler } from "./error-handler";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false })
}));

const servers: FastifyInstance[] = [];

const serverThrowing = async (error: Error) => {
  const server = Fastify();
  servers.push(server);
  const log = { warn: vi.fn(), error: vi.fn() };
  server.addHook("onRequest", async (req) => {
    Object.assign(req, { log });
  });
  await server.register(fastifyErrHandler as never);
  server.post("/token", async () => {
    throw error;
  });
  return { server, log };
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("a token refresh for a paused resource", () => {
  // What the token endpoint raises for a paused resource (toOauthTokenError, covered in oauth-token-error.test.ts).
  const paused = () => {
    const error = new OauthResourceUnavailableError({ message: "The MCP gateway for this project is turned off." });
    return new OauthTokenError({
      code: OauthTokenErrorCode.ServerError,
      message: error.message,
      error,
      statusCode: 503
    });
  };

  test("is answered 503 server_error in the token endpoint's own shape", async () => {
    const { server } = await serverThrowing(paused());
    const res = await server.inject({ method: "POST", url: "/token" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      error: "server_error",
      error_description: "The MCP gateway for this project is turned off."
    });
  });

  test("is expected, so it is logged as a warning without a stack", async () => {
    const { server, log } = await serverThrowing(paused());
    await server.inject({ method: "POST", url: "/token" });
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toMatchObject({
      errorMessage: "The MCP gateway for this project is turned off."
    });
  });

  test("any other server_error from the token endpoint is still logged as an error", async () => {
    const { server, log } = await serverThrowing(
      new OauthTokenError({ code: OauthTokenErrorCode.ServerError, message: "boom", error: new Error("boom") })
    );
    const res = await server.inject({ method: "POST", url: "/token" });
    expect(res.statusCode).toBe(500);
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});

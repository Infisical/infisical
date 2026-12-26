import Fastify, { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";

import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerSlackRoutes } from "./slack-routes";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const buildServer = async (isSignatureValid: boolean) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifyErrHandler);
  const slackInteractionService = {
    isSignatureValid: vi.fn().mockResolvedValue(isSignatureValid),
    acknowledge: vi.fn().mockResolvedValue("")
  };
  await app.register(registerSlackRoutes as never, { slackInteractionService });
  await app.ready();
  return { app, slackInteractionService };
};

describe("POST /interactions", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const postInteraction = (server: FastifyInstance) =>
    server.inject({
      method: "POST",
      url: "/interactions",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "payload=%7B%7D"
    });

  test("should refuse a request whose signature doesn't match without handling it", async () => {
    // Setup
    const built = await buildServer(false);
    app = built.app;

    // Action
    const response = await postInteraction(app);

    // Assert
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ message: "Slack request signature is missing, expired or invalid" });
    expect(built.slackInteractionService.acknowledge).not.toHaveBeenCalled();
  });

  test("should hand a signed request's body to the service as sent", async () => {
    // Setup
    const built = await buildServer(true);
    app = built.app;

    // Action
    const response = await postInteraction(app);

    // Assert
    expect(response.statusCode).toBe(200);
    expect(built.slackInteractionService.acknowledge).toHaveBeenCalledWith("payload=%7B%7D");
  });
});

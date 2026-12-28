import Fastify from "fastify";
import { describe, expect, test } from "vitest";

import { etag } from "@app/server/plugins/etag";
import { responsePolicyHeaders } from "@app/server/plugins/response-policy-headers";

import { registerRemovedProductTombstoneRouter } from "./removed-product-tombstone-router";

const MESSAGE = "The product has been removed.";

describe("registerRemovedProductTombstoneRouter", () => {
  // inject does not reproduce the double send, so this goes over a real socket.
  test("answers 410 once, without sending the reply a second time", async () => {
    const logLines: string[] = [];
    const errors: Error[] = [];
    const server = Fastify({ logger: { level: "warn", stream: { write: (line: string) => logLines.push(line) } } });
    await server.register(etag);
    await server.register(responsePolicyHeaders);
    server.setErrorHandler((error: Error, _req, res) => {
      errors.push(error);
      void res.status(500).send({ message: error.message });
    });
    await server.register(registerRemovedProductTombstoneRouter(MESSAGE), { prefix: "/api/v1/ai/mcp" });

    try {
      const address = await server.listen({ port: 0, host: "127.0.0.1" });
      const responses = await Promise.all(
        ["/api/v1/ai/mcp", "/api/v1/ai/mcp/", "/api/v1/ai/mcp/servers"].map((path) =>
          fetch(`${address}${path}`, { method: "POST" })
        )
      );
      const bodies = await Promise.all(responses.map((res) => res.json()));

      expect(responses.map((res) => res.status)).toEqual([410, 410, 410]);
      expect(bodies.map((body: { message: string }) => body.message)).toEqual([MESSAGE, MESSAGE, MESSAGE]);
      expect(errors).toEqual([]);
      expect(logLines.filter((line) => line.includes("Reply was already sent"))).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

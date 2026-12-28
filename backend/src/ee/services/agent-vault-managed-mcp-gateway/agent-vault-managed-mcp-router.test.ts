import { Readable } from "node:stream";

import fastify from "fastify";
import { describe, expect, test, vi } from "vitest";

import { serializerCompiler, validatorCompiler } from "@app/server/plugins/fastify-zod";

import { registerAgentVaultManagedMcpRouter } from "./agent-vault-managed-mcp-router";

const PROJECT_ID = "66666666-6666-4666-8666-666666666666";

describe("the managed MCP gateway's route", () => {
  test("leaves the unread body stream as the request's body, so a forward to the primary carries it", async () => {
    const server = fastify();
    server.setValidatorCompiler(validatorCompiler);
    server.setSerializerCompiler(serializerCompiler);
    let forwarded: unknown;
    let read = "";
    const handleRequest = vi.fn(
      async ({ body, rawResponse }: { body: Readable; rawResponse: { end: (chunk: string) => void } }) => {
        for await (const chunk of body) read += (chunk as Buffer).toString();
        rawResponse.end("ok");
      }
    );
    server.decorate("services", { agentVaultManagedMcpGateway: { handleRequest } } as never);
    server.decorateRequest("realIp", "203.0.113.7");
    // Where an instance in primary forwarding mode hands the request on.
    server.addHook("preValidation", async (req) => {
      forwarded = req.body;
    });
    await server.register(registerAgentVaultManagedMcpRouter as never);

    const message = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    await server.inject({
      method: "POST",
      url: `/api/agent-vault/projects/${PROJECT_ID}/mcp`,
      headers: { "content-type": "application/json" },
      payload: message
    });

    expect(forwarded).toBeInstanceOf(Readable);
    expect(read).toBe(message);
    await server.close();
  });
});

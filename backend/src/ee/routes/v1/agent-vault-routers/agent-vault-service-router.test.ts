import Fastify from "fastify";
import { expect, test, vi } from "vitest";

import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerAgentVaultServiceRouter } from "./agent-vault-service-router";

vi.mock("@app/server/plugins/auth/verify-auth", () => ({
  verifyAuth: () => async () => {}
}));

test("GitHub installation lookup normalizes the connection ID and wraps the installation", async () => {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  const connectionId = "f011573d-a0cd-40ef-a799-2a8b553e5691";
  const installation = {
    account: { id: 1, login: "example", type: "User" },
    permissions: { contents: "read" },
    repositorySelection: "selected",
    repositories: [{ id: 42, fullName: "example/repository" }]
  };
  const describeGitHubInstallation = vi.fn().mockResolvedValue(installation);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest("actor");
  app.addHook("onRequest", async (request) => {
    request.actor = { orgId: "org-1" } as typeof request.actor;
  });
  app.decorate("services", {
    agentVaultProjectResolver: { resolve: async (_orgId: string, projectId: string) => projectId },
    agentVaultAccessBundle: { describeGitHubInstallation }
  } as never);
  await app.register(registerAgentVaultServiceRouter);

  try {
    const response = await app.inject({
      method: "GET",
      url: `/github-installations/${connectionId.toUpperCase()}?projectId=project-1`
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ installation });
    expect(describeGitHubInstallation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ connectionId, projectId: "project-1" })
    );
  } finally {
    await app.close();
  }
});

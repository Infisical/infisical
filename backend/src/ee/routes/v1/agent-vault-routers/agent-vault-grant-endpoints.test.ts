import Fastify, { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";

import { AgentVaultGrantResource } from "@app/ee/services/agent-vault-grant/agent-vault-grant-types";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerAgentVaultGrantEndpoints } from "./agent-vault-grant-endpoints";

vi.mock("@app/server/plugins/auth/verify-auth", () => ({ verifyAuth: () => async () => {} }));

const SKILL_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

describe("POST /:skillId/members", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const buildServer = () => {
    const server = Fastify().withTypeProvider<ZodTypeProvider>();
    app = server;
    server.setValidatorCompiler(validatorCompiler);
    server.setSerializerCompiler(serializerCompiler);
    const addMembers = vi.fn(async () => ({ members: [], skipped: [], resource: { id: SKILL_ID, name: "runbook" } }));
    server.decorate("services", {
      agentVaultProjectResolver: { resolveFromSkill: async () => "project-1" },
      agentVaultGrant: { addMembers }
    } as never);
    registerAgentVaultGrantEndpoints(server as unknown as FastifyZodProvider, AgentVaultGrantResource.Skill);
    const post = (payload: Record<string, unknown>, suffix = "") =>
      server.inject({ method: "POST", url: `/${SKILL_ID}/members${suffix}`, payload });
    return { addMembers, post };
  };

  test.each(["15m", null])("strips undeclared expiry %j on the existing route", async (expiry) => {
    const { addMembers, post } = buildServer();
    const response = await post({ userIds: [USER_ID], expiry });
    expect(response.statusCode).toBe(200);
    expect(addMembers).toHaveBeenCalledExactlyOnceWith({
      ctx: undefined,
      projectId: "project-1",
      resource: AgentVaultGrantResource.Skill,
      resourceId: SKILL_ID,
      userIds: [USER_ID],
      groupIds: [],
      machineIdentityIds: []
    });
  });

  test("does not register a temporary skill grant route", async () => {
    const { addMembers, post } = buildServer();
    const response = await post({ userIds: [USER_ID], expiry: "15m" }, "/temporary");
    expect(response.statusCode).toBe(404);
    expect(addMembers).not.toHaveBeenCalled();
  });
});

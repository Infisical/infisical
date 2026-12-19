import { createMongoAbility, ForbiddenError } from "@casl/ability";
import { z } from "zod";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { AnthropicClient, AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { aiServiceFactory } from "./ai-service";
import { OrgAiAccess } from "./ai-types";

const createMessage = vi.spyOn(AnthropicClient.prototype, "createMessage").mockResolvedValue({} as never);

const CONNECTION_ID = "0d7f3a52-7d0e-4c55-9a39-0d6c1f0f8b11";
const actor = { org: { id: "org-1" } } as never;

describe("generateStructuredOutput", () => {
  test("refuses an actor without Connect on the org's AI connection before calling the model", async () => {
    const connect = vi.fn(async () => {
      throw new PermissionDeniedError({ message: "denied" });
    });
    const aiService = aiServiceFactory({
      orgDAL: { findById: vi.fn(async () => ({ aiConnectionId: CONNECTION_ID, aiModel: "claude-test" })) },
      connectionAccessService: {
        findById: vi.fn(async () => ({
          id: CONNECTION_ID,
          orgId: "org-1",
          name: "anthropic",
          app: AppConnectionProvider.Anthropic
        })),
        connect
      },
      orgPermissionService: {}
    } as never);

    await expect(
      aiService.generateStructuredOutput({
        actor,
        system: "system",
        prompt: "prompt",
        tool: { name: "answer", description: "Answer", schema: z.object({}) }
      })
    ).rejects.toThrow(PermissionDeniedError);
    expect(connect).toHaveBeenCalledWith(AppConnectionProvider.Anthropic, CONNECTION_ID, actor);
    expect(createMessage).not.toHaveBeenCalled();
  });
});

describe("getOrgAiAccess", () => {
  const build = (connect: () => Promise<unknown>, aiConnectionId: string | null = CONNECTION_ID) =>
    aiServiceFactory({
      orgDAL: { findById: vi.fn(async () => ({ aiConnectionId, aiModel: "claude-test" })) },
      connectionAccessService: {
        findById: vi.fn(async () => ({
          id: CONNECTION_ID,
          orgId: "org-1",
          name: "anthropic",
          app: AppConnectionProvider.Anthropic
        })),
        connect: vi.fn(connect)
      },
      orgPermissionService: {}
    } as never);

  test("allows an actor with Connect on the org's AI connection", async () => {
    await expect(build(async () => ({})).getOrgAiAccess(actor)).resolves.toEqual({
      access: OrgAiAccess.Allowed,
      connectionId: CONNECTION_ID
    });
  });

  test("reports no access for an actor without Connect", async () => {
    const denied = async () => {
      throw new ForbiddenError(createMongoAbility([]));
    };
    await expect(build(denied).getOrgAiAccess(actor)).resolves.toEqual({
      access: OrgAiAccess.NoAccess,
      connectionId: CONNECTION_ID
    });
  });

  test("reports no model when the org has none", async () => {
    await expect(build(async () => ({}), null).getOrgAiAccess(actor)).resolves.toEqual({ access: OrgAiAccess.NoModel });
  });
});

describe("generateStructuredOutputForOrg", () => {
  test("refuses when the org's AI connection is not the one checked for the caller", async () => {
    const reveal = vi.fn();
    const aiService = aiServiceFactory({
      orgDAL: { findById: vi.fn(async () => ({ aiConnectionId: CONNECTION_ID, aiModel: "claude-test" })) },
      connectionAccessService: {
        findById: vi.fn(async () => ({
          id: CONNECTION_ID,
          orgId: "org-1",
          name: "anthropic",
          app: AppConnectionProvider.Anthropic
        })),
        reveal
      },
      orgPermissionService: {}
    } as never);

    await expect(
      aiService.generateStructuredOutputForOrg({
        orgId: "org-1",
        connectionId: "5b0b0a7e-2f8e-4a51-9d55-6f4b2c3d1e00",
        system: "system",
        prompt: "prompt",
        tool: { name: "answer", description: "Answer", schema: z.object({}) }
      })
    ).rejects.toThrow("AI model changed");
    expect(reveal).not.toHaveBeenCalled();
  });
});

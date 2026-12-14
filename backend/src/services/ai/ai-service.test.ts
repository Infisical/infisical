import { z } from "zod";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { createAnthropicMessage, AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { aiServiceFactory } from "./ai-service";

vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAnthropicMessage: vi.fn()
}));

const CONNECTION_ID = "0d7f3a52-7d0e-4c55-9a39-0d6c1f0f8b11";
const actor = { org: { id: "org-1" } } as never;

describe("generateStructuredOutput", () => {
  test("refuses an actor without Connect on the org's AI connection before calling the model", async () => {
    const connectAppConnectionById = vi.fn(async () => {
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
        connect: connectAppConnectionById
      },
      orgPermissionService: {},
      kmsDataKeyService: {}
    } as never);

    await expect(
      aiService.generateStructuredOutput({
        actor,
        system: "system",
        prompt: "prompt",
        tool: { name: "answer", description: "Answer", schema: z.object({}) }
      })
    ).rejects.toThrow(PermissionDeniedError);
    expect(connectAppConnectionById).toHaveBeenCalledWith(AppConnectionProvider.Anthropic, CONNECTION_ID, actor);
    expect(createAnthropicMessage).not.toHaveBeenCalled();
  });
});

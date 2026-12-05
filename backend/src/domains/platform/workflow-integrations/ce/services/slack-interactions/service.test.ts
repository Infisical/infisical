import crypto from "node:crypto";

import { buildWorkflowIntegrations } from "../../testing/build-workflow-integrations";
import { TSlackInteractionHandler } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const SIGNING_SECRET = "slack-signing-secret";
const NOW = new Date("2026-03-01T12:00:00.000Z");
const nowSeconds = Math.floor(NOW.getTime() / 1000);

const sign = (body: string, timestamp: number, secret = SIGNING_SECRET) =>
  `v0=${crypto.createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

const build = (signingSecret: string | null = SIGNING_SECRET) =>
  buildWorkflowIntegrations({
    now: () => NOW,
    slack: { clientId: "id", clientSecret: "secret", signingSecret: signingSecret ?? undefined }
  });

const recordingHandler = (immediate: ReturnType<TSlackInteractionHandler["immediateResponse"]> = null) => {
  const handled: string[] = [];
  const handler: TSlackInteractionHandler = {
    immediateResponse: () => immediate,
    handle: async (body) => {
      handled.push(body);
    }
  };
  return { handler, handled };
};

describe("SlackInteractionService.isSignatureValid", () => {
  test("should accept a body signed with the instance's signing secret", async () => {
    // Setup
    const h = await build();
    const body = "payload=%7B%7D";

    // Action
    const valid = await h.module.slackInteractionService.isSignatureValid({
      rawBody: body,
      timestamp: String(nowSeconds),
      signature: sign(body, nowSeconds)
    });

    // Assert
    expect(valid).toBe(true);
  });

  test("should refuse a tampered body, another secret, a stale timestamp and missing headers", async () => {
    // Setup
    const h = await build();
    const body = "payload=%7B%7D";
    const stale = nowSeconds - 6 * 60;
    const check = (input: { rawBody: string; timestamp?: string; signature?: string }) =>
      h.module.slackInteractionService.isSignatureValid(input);

    // Action
    const results = await Promise.all([
      check({ rawBody: `${body}x`, timestamp: String(nowSeconds), signature: sign(body, nowSeconds) }),
      check({ rawBody: body, timestamp: String(nowSeconds), signature: sign(body, nowSeconds, "other-secret") }),
      check({ rawBody: body, timestamp: String(stale), signature: sign(body, stale) }),
      check({ rawBody: body, timestamp: "not-a-number", signature: sign(body, nowSeconds) }),
      check({ rawBody: body, signature: sign(body, nowSeconds) }),
      check({ rawBody: body, timestamp: String(nowSeconds) })
    ]);

    // Assert
    expect(results).toEqual([false, false, false, false, false, false]);
  });

  test("should refuse everything when the instance has no signing secret", async () => {
    // Setup
    const h = await build(null);
    const body = "payload=%7B%7D";

    // Action
    const valid = await h.module.slackInteractionService.isSignatureValid({
      rawBody: body,
      timestamp: String(nowSeconds),
      signature: sign(body, nowSeconds, "")
    });

    // Assert
    expect(valid).toBe(false);
  });
});

describe("SlackInteractionService.acknowledge", () => {
  test("should acknowledge and hand the body to the registered handler", async () => {
    // Setup
    const h = await build();
    const { handler, handled } = recordingHandler();
    h.module.slackInteractionService.registerHandler(handler);

    // Action
    const response = h.module.slackInteractionService.acknowledge("payload=1");
    await vi.waitFor(() => expect(handled).toHaveLength(1));

    // Assert
    expect(response).toBe("");
    expect(handled).toEqual(["payload=1"]);
  });

  test("should answer with the handler's immediate response and not run the follow-up", async () => {
    // Setup
    const h = await build();
    const immediate = { response_action: "errors" as const, errors: { reason: "Not allowed" } };
    const { handler, handled } = recordingHandler(immediate);
    h.module.slackInteractionService.registerHandler(handler);

    // Action
    const response = h.module.slackInteractionService.acknowledge("payload=1");

    // Assert
    expect(response).toEqual(immediate);
    expect(handled).toEqual([]);
  });

  test("should acknowledge an interaction when no handler is registered", async () => {
    // Setup
    const h = await build();

    // Action
    const response = h.module.slackInteractionService.acknowledge("payload=1");

    // Assert
    expect(response).toBe("");
  });

  test("should refuse a second handler", async () => {
    // Setup
    const h = await build();
    h.module.slackInteractionService.registerHandler(recordingHandler().handler);

    // Action
    const register = () => h.module.slackInteractionService.registerHandler(recordingHandler().handler);

    // Assert
    expect(register).toThrow();
  });
});

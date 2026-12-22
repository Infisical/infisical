import crypto, { randomUUID } from "node:crypto";

import {
  SLACK_CHANNEL_BOT_SCOPES,
  SLACK_COMMAND_BOT_SCOPES,
  SLACK_DIRECT_MESSAGE_BOT_SCOPES
} from "../../models/slack-installation";
import { buildWorkflowIntegrations } from "../../testing/build-workflow-integrations";
import { slackInstallation, slackIntegration } from "../../testing/workflow-integration-fixture";
import { TSlackCommandHandler, TSlackCommandInvocation, TSlackInteractionHandler } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const SIGNING_SECRET = "slack-signing-secret";
const NOW = new Date("2026-03-01T12:00:00.000Z");
const nowSeconds = Math.floor(NOW.getTime() / 1000);

const sign = (body: string, timestamp: number, secret = SIGNING_SECRET) =>
  `v0=${crypto.createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

const build = (signingSecret: string | null = SIGNING_SECRET, commandsEnabled = Boolean(signingSecret)) =>
  buildWorkflowIntegrations({
    now: () => NOW,
    slack: { clientId: "id", clientSecret: "secret", signingSecret: signingSecret ?? undefined, commandsEnabled }
  });

const recordingHandler = (
  immediate: Awaited<ReturnType<TSlackInteractionHandler["immediateResponse"]>> = null,
  prefix = "approval_"
) => {
  const handled: string[] = [];
  const handler: TSlackInteractionHandler = {
    prefix,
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

const interaction = (payload: Record<string, unknown>) => `payload=${encodeURIComponent(JSON.stringify(payload))}`;
const click = (actionId: string) =>
  interaction({ type: "block_actions", user: { id: "U1" }, actions: [{ action_id: actionId }] });

describe("SlackInteractionService.acknowledge", () => {
  test("should acknowledge and hand the body to the handler whose prefix matches", async () => {
    // Setup
    const h = await build();
    const approvals = recordingHandler();
    const pam = recordingHandler(null, "pam_");
    h.module.slackInteractionService.registerHandler(approvals.handler);
    h.module.slackInteractionService.registerHandler(pam.handler);
    const body = click("pam_cancel");

    // Action
    const response = await h.module.slackInteractionService.acknowledge(body);
    await vi.waitFor(() => expect(pam.handled).toHaveLength(1));

    // Assert
    expect(response).toBe("");
    expect(pam.handled).toEqual([body]);
    expect(approvals.handled).toEqual([]);
  });

  test("should route option loads and modal submissions by their action and callback ids", async () => {
    // Setup
    const h = await build();
    const pam = recordingHandler({ options: [] }, "pam_");
    h.module.slackInteractionService.registerHandler(pam.handler);

    // Action
    const responses = await Promise.all([
      h.module.slackInteractionService.acknowledge(
        interaction({ type: "block_suggestion", user: { id: "U1" }, action_id: "pam_account" })
      ),
      h.module.slackInteractionService.acknowledge(
        interaction({ type: "view_submission", user: { id: "U1" }, view: { callback_id: "pam_request" } })
      ),
      h.module.slackInteractionService.acknowledge(
        interaction({ type: "view_submission", user: { id: "U1" }, view: { callback_id: "other_modal" } })
      )
    ]);

    // Assert
    expect(responses).toEqual([{ options: [] }, { options: [] }, ""]);
  });

  test("should answer with the handler's immediate response and not run the follow-up", async () => {
    // Setup
    const h = await build();
    const immediate = { response_action: "errors" as const, errors: { reason: "Not allowed" } };
    const { handler, handled } = recordingHandler(immediate);
    h.module.slackInteractionService.registerHandler(handler);

    // Action
    const response = await h.module.slackInteractionService.acknowledge(click("approval_approve"));

    // Assert
    expect(response).toEqual(immediate);
    expect(handled).toEqual([]);
  });

  test("should acknowledge an interaction no handler claims, or that isn't a Slack payload", async () => {
    // Setup
    const h = await build();
    const { handler, handled } = recordingHandler();
    h.module.slackInteractionService.registerHandler(handler);

    // Action
    const responses = await Promise.all([
      h.module.slackInteractionService.acknowledge(click("unknown_action")),
      h.module.slackInteractionService.acknowledge("payload=1")
    ]);

    // Assert
    expect(responses).toEqual(["", ""]);
    expect(handled).toEqual([]);
  });

  test("should refuse a handler whose prefix overlaps another's", async () => {
    // Setup
    const h = await build();
    h.module.slackInteractionService.registerHandler(recordingHandler().handler);

    // Action
    const register = (prefix: string) => () =>
      h.module.slackInteractionService.registerHandler(recordingHandler(null, prefix).handler);

    // Assert
    expect(register("approval_")).toThrow();
    expect(register("approval_x")).toThrow();
    expect(register("app")).toThrow();
    expect(register("pam_")).not.toThrow();
  });
});

const command = (fields: Record<string, string>) =>
  new URLSearchParams({
    command: "/infisical",
    text: "",
    team_id: "T1",
    user_id: "U1",
    trigger_id: "trigger-1",
    ...fields
  }).toString();

const COMMAND_SCOPES = [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES, ...SLACK_COMMAND_BOT_SCOPES];

const recordingCommand = () => {
  const invocations: TSlackCommandInvocation[] = [];
  const handler: TSlackCommandHandler = {
    subcommand: "pam",
    description: "Request access to a PAM account",
    handle: async (invocation) => {
      invocations.push(invocation);
    }
  };
  return { handler, invocations };
};

describe("SlackInteractionService.acknowledgeCommand", () => {
  const seedWorkspace = async (
    h: Awaited<ReturnType<typeof build>>,
    overrides: { orgId?: string; slashCommandsEnabled?: boolean; botScopes?: string[] } = {}
  ) => {
    const installation = slackInstallation({
      teamId: "T1",
      botScopes: overrides.botScopes ?? COMMAND_SCOPES,
      slashCommandsEnabled: overrides.slashCommandsEnabled ?? true
    });
    return h.seed(slackIntegration({ orgId: overrides.orgId ?? randomUUID(), installation }));
  };

  test("should hand the subcommand to its handler with the org of the workspace's integration", async () => {
    // Setup
    const h = await build();
    const integration = await seedWorkspace(h);
    const { handler, invocations } = recordingCommand();
    h.module.slackInteractionService.registerCommand(handler);

    // Action
    const response = await h.module.slackInteractionService.acknowledgeCommand(
      command({ text: "PAM  prod-db", api_app_id: integration.slackInstallation().appId })
    );
    await vi.waitFor(() => expect(invocations).toHaveLength(1));

    // Assert
    expect(response).toBe("");
    expect(invocations).toEqual([
      {
        integrations: [{ orgId: integration.orgId, integrationId: integration.id }],
        slackUserId: "U1",
        triggerId: "trigger-1"
      }
    ]);
  });

  test("should hand over one ready integration per org when several orgs use the workspace", async () => {
    // Setup
    const h = await build();
    await seedWorkspace(h, { botScopes: [...SLACK_CHANNEL_BOT_SCOPES] });
    await seedWorkspace(h, { slashCommandsEnabled: false });
    const first = await seedWorkspace(h);
    await seedWorkspace(h, { orgId: first.orgId });
    const second = await seedWorkspace(h);
    const { handler, invocations } = recordingCommand();
    h.module.slackInteractionService.registerCommand(handler);

    // Action
    await h.module.slackInteractionService.acknowledgeCommand(command({ text: "pam" }));
    await vi.waitFor(() => expect(invocations).toHaveLength(1));

    // Assert
    expect(invocations[0].integrations).toEqual([
      { orgId: first.orgId, integrationId: first.id },
      { orgId: second.orgId, integrationId: second.id }
    ]);
  });

  test("should list the subcommands privately for help, an empty command or an unknown one", async () => {
    // Setup
    const h = await build();
    await seedWorkspace(h);
    const { handler, invocations } = recordingCommand();
    h.module.slackInteractionService.registerCommand(handler);

    // Action
    const responses = await Promise.all(
      ["", "help", "secrets"].map((text) => h.module.slackInteractionService.acknowledgeCommand(command({ text })))
    );

    // Assert
    responses.forEach((response) => {
      expect(response).toMatchObject({ response_type: "ephemeral" });
      expect(response && response.text).toContain("`/infisical pam`: Request access to a PAM account");
    });
    expect(invocations).toEqual([]);
  });

  test("should tell the user when no integration answers for the workspace", async () => {
    // Setup
    const h = await build();
    await seedWorkspace(h, { slashCommandsEnabled: false });
    const { handler, invocations } = recordingCommand();
    h.module.slackInteractionService.registerCommand(handler);

    // Action
    const responses = await Promise.all([
      h.module.slackInteractionService.acknowledgeCommand(command({ text: "pam" })),
      h.module.slackInteractionService.acknowledgeCommand(command({ text: "pam", team_id: "T-other" }))
    ]);

    // Assert
    responses.forEach((response) => expect(response && response.text).toContain("isn't turned on"));
    expect(invocations).toEqual([]);
  });

  test("should refuse a command from another Slack app", async () => {
    // Setup
    const h = await build();
    await seedWorkspace(h);
    const { handler, invocations } = recordingCommand();
    h.module.slackInteractionService.registerCommand(handler);

    // Action
    const response = await h.module.slackInteractionService.acknowledgeCommand(
      command({ text: "pam", api_app_id: "A-another-app" })
    );

    // Assert
    expect(response && response.text).toContain("isn't turned on");
    expect(invocations).toEqual([]);
  });

  test("should ask for a reconnect when the install lacks the commands scope", async () => {
    // Setup
    const h = await build();
    await seedWorkspace(h, { botScopes: [...SLACK_CHANNEL_BOT_SCOPES, ...SLACK_DIRECT_MESSAGE_BOT_SCOPES] });
    const { handler, invocations } = recordingCommand();
    h.module.slackInteractionService.registerCommand(handler);

    // Action
    const response = await h.module.slackInteractionService.acknowledgeCommand(command({ text: "pam" }));

    // Assert
    expect(response && response.text).toContain("reconnected");
    expect(invocations).toEqual([]);
  });

  test("should refuse every command while the instance has slash commands turned off", async () => {
    // Setup
    const h = await build(SIGNING_SECRET, false);
    await seedWorkspace(h);
    const { handler, invocations } = recordingCommand();
    h.module.slackInteractionService.registerCommand(handler);

    // Action
    const responses = await Promise.all(
      ["pam", "help"].map((text) => h.module.slackInteractionService.acknowledgeCommand(command({ text })))
    );

    // Assert
    expect(responses.map((response) => response && response.text)).toEqual([
      expect.stringContaining("isn't turned on for this Infisical instance"),
      expect.stringContaining("isn't turned on for this Infisical instance")
    ]);
    expect(invocations).toEqual([]);
  });

  test("should ignore a body that isn't a slash command", async () => {
    // Setup
    const h = await build();

    // Action
    const response = await h.module.slackInteractionService.acknowledgeCommand("payload=1");

    // Assert
    expect(response).toBe("");
  });
});

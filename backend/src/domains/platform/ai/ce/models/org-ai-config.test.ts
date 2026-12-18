import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { OrgAiConfig, TOrgAiConfigConnection } from "./org-ai-config";

const ORG_ID = "4c3a2a6e-8b0f-4f43-9d5c-1d2b3c4d5e6f";
const CONNECTION_ID = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";

const anthropicConnection = (overrides: Partial<TOrgAiConfigConnection> = {}): TOrgAiConfigConnection => ({
  id: CONNECTION_ID,
  name: "Claude",
  orgId: ORG_ID,
  app: AppConnectionProvider.Anthropic,
  projectId: null,
  ...overrides
});

describe("OrgAiConfig.resolve", () => {
  test("should resolve the saved model on the org's Anthropic connection", () => {
    // Action
    const config = OrgAiConfig.resolve({
      orgId: ORG_ID,
      settings: { connectionId: CONNECTION_ID, model: "claude-x" },
      connection: anthropicConnection()
    });

    // Assert
    expect(config?.toModel()).toEqual({ connectionId: CONNECTION_ID, connectionName: "Claude", model: "claude-x" });
  });

  test.each([
    ["no settings", null, anthropicConnection()],
    ["no connection saved", { connectionId: null, model: "claude-x" }, anthropicConnection()],
    ["no model saved", { connectionId: CONNECTION_ID, model: null }, anthropicConnection()],
    ["the connection is gone", { connectionId: CONNECTION_ID, model: "claude-x" }, undefined],
    [
      "another org's connection",
      { connectionId: CONNECTION_ID, model: "claude-x" },
      anthropicConnection({ orgId: "other" })
    ],
    [
      "a connection that isn't Anthropic",
      { connectionId: CONNECTION_ID, model: "claude-x" },
      anthropicConnection({ app: AppConnectionProvider.Jira })
    ]
  ])("should resolve nothing when %s", (_case, settings, connection) => {
    // Action
    const config = OrgAiConfig.resolve({ orgId: ORG_ID, settings, connection });

    // Assert
    expect(config).toBeNull();
  });
});

describe("OrgAiConfig rules", () => {
  test("should refuse a missing model", () => {
    // Action
    const act = () => OrgAiConfig.assertModelChosen(null);

    // Assert
    expect(act).toThrow(RuleViolationError);
    expect(act).toThrow("Choose a model for the AI connection");
  });

  test("should refuse a missing connection or another org's as not found", () => {
    // Action
    const missing = () => OrgAiConfig.assertConnectionInOrg(CONNECTION_ID, undefined, ORG_ID);
    const foreign = () => OrgAiConfig.assertConnectionInOrg(CONNECTION_ID, anthropicConnection({ orgId: "x" }), ORG_ID);

    // Assert
    expect(missing).toThrow(EntityNotFoundError);
    expect(missing).toThrow(`Could not find App Connection with ID '${CONNECTION_ID}'`);
    expect(foreign).toThrow(EntityNotFoundError);
  });

  test("should refuse a project-level connection", () => {
    // Action
    const act = () => OrgAiConfig.assertOrgLevel(anthropicConnection({ projectId: "project-1" }));

    // Assert
    expect(act).toThrow(
      "App Connection 'Claude' belongs to a project. The organization's AI model needs an organization-level Anthropic connection."
    );
  });

  test("should refuse a model the connection doesn't offer", () => {
    // Action
    const act = () =>
      OrgAiConfig.choose({
        orgId: ORG_ID,
        connection: anthropicConnection(),
        model: "claude-x",
        offeredModelIds: ["claude-y"]
      });

    // Assert
    expect(act).toThrow(RuleViolationError);
    expect(act).toThrow("Anthropic connection 'Claude' doesn't have access to model 'claude-x'");
  });

  test("should choose an offered model", () => {
    // Action
    const config = OrgAiConfig.choose({
      orgId: ORG_ID,
      connection: anthropicConnection(),
      model: "claude-x",
      offeredModelIds: ["claude-y", "claude-x"]
    });

    // Assert
    expect(config.toJSON()).toEqual({
      orgId: ORG_ID,
      connectionId: CONNECTION_ID,
      connectionName: "Claude",
      model: "claude-x"
    });
    expect(config.toSettings()).toEqual({ connectionId: CONNECTION_ID, model: "claude-x" });
  });
});

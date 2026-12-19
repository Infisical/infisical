import { OrgMembershipRole } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSet,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";

import { buildAi } from "../../testing/build-ai";

const ORG_ID = "6f0a3b1e-2c4d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER_ORG_ID = "7a1b4c2f-3d5e-4f60-9bac-1d2e3f4a5b6c";

const settingsRule = (action: OrgPermissionActions) =>
  ({ action, subject: OrgPermissionSubjects.Settings }) as TPermissionRule<OrgPermissionSet>;

describe("OrgAiConfigService.getOrgAiConfig", () => {
  test("should refuse an actor without Settings Read", async () => {
    // Setup
    const { orgAiConfigService, memberWithRules } = buildAi();
    const actor = await memberWithRules([]);

    // Action
    const result = orgAiConfigService.getOrgAiConfig(actor);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should return null when AI is off", async () => {
    // Setup
    const { orgAiConfigService, member } = buildAi();
    const actor = await member();

    // Action
    const result = await orgAiConfigService.getOrgAiConfig(actor);

    // Assert
    expect(result).toBeNull();
  });

  test("should return the saved model with its connection", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection, setAiSettings } = buildAi();
    const actor = await member();
    const connection = addConnection(actor.org.id, { name: "claude" });
    await setAiSettings(actor.org.id, {
      connectionId: connection.id,
      model: "claude-test"
    });

    // Action
    const result = await orgAiConfigService.getOrgAiConfig(actor);

    // Assert
    expect(result).toEqual({
      connectionId: connection.id,
      connectionName: "claude",
      model: "claude-test"
    });
  });
});

describe("OrgAiConfigService.getOrgAiModel", () => {
  test("should return null for a connection that is not Anthropic", async () => {
    // Setup
    const { orgAiConfigService, addConnection, setAiSettings } = buildAi();
    const orgId = ORG_ID;
    const connection = addConnection(orgId, { app: AppConnectionProvider.AWS });
    await setAiSettings(orgId, {
      connectionId: connection.id,
      model: "claude-test"
    });

    // Action
    const result = await orgAiConfigService.getOrgAiModel(orgId);

    // Assert
    expect(result).toBeNull();
  });

  test("should return null for another org's connection", async () => {
    // Setup
    const { orgAiConfigService, addConnection, setAiSettings } = buildAi();
    const connection = addConnection(OTHER_ORG_ID);
    await setAiSettings(ORG_ID, {
      connectionId: connection.id,
      model: "claude-test"
    });

    // Action
    const result = await orgAiConfigService.getOrgAiModel(ORG_ID);

    // Assert
    expect(result).toBeNull();
  });

  test("should return null when the org has no model chosen", async () => {
    // Setup
    const { orgAiConfigService, addConnection, setAiSettings } = buildAi();
    const connection = addConnection(ORG_ID);
    await setAiSettings(ORG_ID, { connectionId: connection.id, model: null });

    // Action
    const result = await orgAiConfigService.getOrgAiModel(ORG_ID);

    // Assert
    expect(result).toBeNull();
  });
});

describe("OrgAiConfigService.updateOrgAiConfig", () => {
  test("should refuse an actor without Settings Edit", async () => {
    // Setup
    const { orgAiConfigService, memberWithRules, aiModelClient } = buildAi();
    const actor = await memberWithRules([settingsRule(OrgPermissionActions.Read)]);

    // Action
    const result = orgAiConfigService.updateOrgAiConfig({ connectionId: null, model: null }, actor);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(aiModelClient.modelListings).toEqual([]);
  });

  test("should turn AI off for a null connection", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection, setAiSettings, organizationsService } = buildAi();
    const actor = await member();
    const connection = addConnection(actor.org.id);
    await setAiSettings(actor.org.id, {
      connectionId: connection.id,
      model: "claude-test"
    });

    // Action
    const result = await orgAiConfigService.updateOrgAiConfig({ connectionId: null, model: "ignored" }, actor);

    // Assert
    expect(result).toBeNull();
    expect(await organizationsService.findAiSettings(actor.org.id)).toEqual({
      connectionId: null,
      model: null
    });
  });

  test("should ask for a model when a connection is given without one", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection } = buildAi();
    const actor = await member();
    const connection = addConnection(actor.org.id);

    // Action
    const result = orgAiConfigService.updateOrgAiConfig({ connectionId: connection.id, model: null }, actor);

    // Assert
    await expect(result).rejects.toThrow("Choose a model for the AI connection");
  });

  test("should refuse a missing connection as not found", async () => {
    // Setup
    const { orgAiConfigService, member } = buildAi();
    const actor = await member();

    // Action
    const result = orgAiConfigService.updateOrgAiConfig(
      {
        connectionId: "9d1c4c0e-5f5a-4d6e-8a52-1f5c6a1d2b33",
        model: "claude-test"
      },
      actor
    );

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("should refuse another org's connection as not found", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection } = buildAi();
    const actor = await member();
    const connection = addConnection(OTHER_ORG_ID);

    // Action
    const result = orgAiConfigService.updateOrgAiConfig({ connectionId: connection.id, model: "claude-test" }, actor);

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow(`Could not find App Connection with ID '${connection.id}'`);
  });

  test("should refuse a project connection", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection } = buildAi();
    const actor = await member();
    const connection = addConnection(actor.org.id, {
      name: "project-claude",
      projectId: "project-1"
    });

    // Action
    const result = orgAiConfigService.updateOrgAiConfig({ connectionId: connection.id, model: "claude-test" }, actor);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("App Connection 'project-claude' belongs to a project.");
  });

  test("should refuse an actor without Connect on the connection before asking Anthropic", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection, aiModelClient } = buildAi({ canConnect: false });
    const actor = await member();
    const connection = addConnection(actor.org.id);

    // Action
    const result = orgAiConfigService.updateOrgAiConfig({ connectionId: connection.id, model: "claude-test" }, actor);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(aiModelClient.modelListings).toEqual([]);
  });

  test("should turn a failure listing models from Anthropic into a user-facing error", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection, aiModelClient, organizationsService } = buildAi();
    const actor = await member();
    const connection = addConnection(actor.org.id);
    aiModelClient.failListModels(new Error("invalid x-api-key"));

    // Action
    const result = orgAiConfigService.updateOrgAiConfig({ connectionId: connection.id, model: "claude-test" }, actor);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Couldn't check the model with Anthropic: invalid x-api-key");
    expect(await organizationsService.findAiSettings(actor.org.id)).toEqual({
      connectionId: null,
      model: null
    });
  });

  test("should refuse a model the connection doesn't offer", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection, aiModelClient } = buildAi();
    const actor = await member();
    const connection = addConnection(actor.org.id, { name: "claude" });
    aiModelClient.offerModels("claude-other");

    // Action
    const result = orgAiConfigService.updateOrgAiConfig({ connectionId: connection.id, model: "claude-test" }, actor);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Anthropic connection 'claude' doesn't have access to model 'claude-test'");
  });

  test("should save the connection and model through Organizations and return them", async () => {
    // Setup
    const { orgAiConfigService, member, addConnection, aiModelClient, organizationsService } = buildAi();
    const actor = await member(OrgMembershipRole.Admin);
    const connection = addConnection(actor.org.id, { name: "claude" });
    aiModelClient.offerModels("claude-other", "claude-test");

    // Action
    const result = await orgAiConfigService.updateOrgAiConfig(
      { connectionId: connection.id, model: "claude-test" },
      actor
    );

    // Assert
    expect(result).toEqual({
      connectionId: connection.id,
      connectionName: "claude",
      model: "claude-test"
    });
    expect(await organizationsService.findAiSettings(actor.org.id)).toEqual({
      connectionId: connection.id,
      model: "claude-test"
    });
    expect(await orgAiConfigService.getOrgAiModel(actor.org.id)).toEqual(result);
  });
});

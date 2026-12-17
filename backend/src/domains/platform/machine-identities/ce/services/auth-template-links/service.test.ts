import { describe, expect, test } from "vitest";

import { TTransaction } from "@app/domains/lib/transactions";

import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { AuthTemplateMethod, TLinkedAuthTemplate } from "../dependencies";
import { AUTH_TEMPLATE_PLAN_MESSAGE, AuthTemplateLinks } from "./service";

const TEMPLATE: TLinkedAuthTemplate = {
  id: "template-1",
  name: "github",
  authMethod: AuthTemplateMethod.Oidc,
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  fields: {},
  gatewayId: null,
  gatewayV2Id: null,
  gatewayPoolId: null
};

const TX = {} as TTransaction;

const build = (lockedUpdatedAt: Date | null = TEMPLATE.updatedAt) =>
  new AuthTemplateLinks({ lockStore: { findUpdatedAtForShare: async () => lockedUpdatedAt } });

const RESOLVE_INPUT = {
  actor: buildActor(),
  orgId: ORG_ID,
  templateId: TEMPLATE.id,
  authMethod: AuthTemplateMethod.Oidc,
  notFoundLabel: "OIDC"
};

describe("AuthTemplateLinks.resolveForLink", () => {
  test("should refuse with the plan message when no resolver is registered", async () => {
    // Setup
    const links = build();

    // Action
    const result = links.resolveForLink(RESOLVE_INPUT);

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: AUTH_TEMPLATE_PLAN_MESSAGE });
  });

  test("should answer what the registered resolver answers", async () => {
    // Setup
    const links = build();
    links.register({ resolveForLink: async () => TEMPLATE, findName: async () => TEMPLATE.name });

    // Action
    const resolved = await links.resolveForLink(RESOLVE_INPUT);

    // Assert
    expect(resolved).toBe(TEMPLATE);
  });
});

describe("AuthTemplateLinks.register", () => {
  test("should refuse a second resolver", () => {
    // Setup
    const links = build();
    const resolver = { resolveForLink: async () => TEMPLATE, findName: async () => TEMPLATE.name };
    links.register(resolver);

    // Action
    const result = () => links.register(resolver);

    // Assert
    expect(result).toThrow("Machine Identities: an auth template resolver was already registered");
  });
});

describe("AuthTemplateLinks.findName", () => {
  test("should answer undefined when no resolver is registered", async () => {
    // Setup
    const links = build();

    // Action
    const name = await links.findName({ orgId: ORG_ID, templateId: TEMPLATE.id });

    // Assert
    expect(name).toBeUndefined();
  });
});

describe("AuthTemplateLinks.assertUnchangedForLink", () => {
  test("should pass a template unchanged since it was resolved", async () => {
    // Setup
    const links = build();

    // Action
    const result = links.within(TX).assertUnchangedForLink(TEMPLATE);

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should refuse a template deleted since it was resolved", async () => {
    // Setup
    const links = build(null);

    // Action
    const result = links.within(TX).assertUnchangedForLink(TEMPLATE);

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "Auth template 'github' was deleted while this request was in progress"
    });
  });

  test("should refuse a template modified since it was resolved", async () => {
    // Setup
    const links = build(new Date("2026-02-01T00:00:00Z"));

    // Action
    const result = links.within(TX).assertUnchangedForLink(TEMPLATE);

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "StateConflictError",
      message: "Auth template 'github' was modified while this request was in progress. Retry the request."
    });
  });
});

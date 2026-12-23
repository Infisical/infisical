import { describe, expect, test, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";

import {
  attributeChangeToActor,
  attributeChangeToApprovalRequester,
  CertificateChangeVia,
  getRequestVia,
  toStoredCertificateChange
} from "./certificate-change-attribution";
import { PKI_TEXT_COLUMN_MAX_LENGTH } from "./certificate-constants";

vi.mock("@app/lib/logger", () => ({ logger: { warn: vi.fn() } }));

const actorWith = (principal: { type: ActorType; id: string }, userAgentType?: string) =>
  ({
    principal,
    org: { id: "org-1" },
    audit: { origin: () => ({ userAgentType }) }
  }) as unknown as TActorContext;

const user = { type: ActorType.USER, id: "user-1" };

describe("getRequestVia", () => {
  test.each([
    [UserAgentType.WEB, CertificateChangeVia.Ui],
    [UserAgentType.TERRAFORM, CertificateChangeVia.Terraform],
    [UserAgentType.CLI, CertificateChangeVia.Cli],
    [UserAgentType.K8_OPERATOR, CertificateChangeVia.KubernetesOperator],
    [UserAgentType.NODE_SDK, CertificateChangeVia.Sdk],
    [UserAgentType.PYTHON_SDK, CertificateChangeVia.Sdk],
    [UserAgentType.REMOTE_MCP, CertificateChangeVia.Mcp],
    [UserAgentType.SLACK, CertificateChangeVia.Api],
    [UserAgentType.OTHER, CertificateChangeVia.Api],
    [undefined, CertificateChangeVia.Api],
    ["a-client-type-added-later", CertificateChangeVia.Api]
  ])("records a request from a %s client as %s", (userAgentType, via) => {
    expect(getRequestVia(actorWith(user, userAgentType))).toBe(via);
  });
});

describe("attributeChangeToActor", () => {
  test("attributes the change to the user or machine identity that sent the request", () => {
    expect(attributeChangeToActor(actorWith(user, UserAgentType.WEB))).toEqual({
      actorType: ActorType.USER,
      actorId: "user-1",
      via: CertificateChangeVia.Ui
    });
    expect(attributeChangeToActor(actorWith({ type: ActorType.IDENTITY, id: "identity-1" }))).toEqual({
      actorType: ActorType.IDENTITY,
      actorId: "identity-1",
      via: CertificateChangeVia.Api
    });
  });

  test("records no ID for the platform, whose principal ID isn't a user or identity", () => {
    expect(attributeChangeToActor(actorWith({ type: ActorType.PLATFORM, id: "platform" }))).toMatchObject({
      actorType: ActorType.PLATFORM,
      actorId: null
    });
  });
});

describe("attributeChangeToApprovalRequester", () => {
  test("attributes an approved action to whoever requested it, through the approval request", () => {
    expect(attributeChangeToApprovalRequester({ requesterId: "user-1", machineIdentityId: null })).toEqual({
      actorType: ActorType.USER,
      actorId: "user-1",
      via: CertificateChangeVia.ApprovalRequest
    });
    expect(attributeChangeToApprovalRequester({ requesterId: null, machineIdentityId: "identity-1" })).toEqual({
      actorType: ActorType.IDENTITY,
      actorId: "identity-1",
      via: CertificateChangeVia.ApprovalRequest
    });
  });
});

describe("toStoredCertificateChange", () => {
  const change = { actorType: ActorType.USER, actorId: "user-1", via: CertificateChangeVia.Api };

  test.each([
    ["their full name", { firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" }, "Ada Lovelace"],
    [
      "their email when they have no name",
      { firstName: "", lastName: null, email: "ada@example.com" },
      "ada@example.com"
    ],
    ["their username when they have neither", { firstName: null, email: null, username: "ada" }, "ada"]
  ])("names a user by %s", async (_label, row, name) => {
    const stored = await toStoredCertificateChange(
      { userDAL: { findById: vi.fn().mockResolvedValue(row) }, machineIdentityService: { findById: vi.fn() } },
      change
    );
    expect(stored.actorName).toBe(name);
  });

  test("cuts a name to the column's length", async () => {
    const stored = await toStoredCertificateChange(
      {
        userDAL: { findById: vi.fn().mockResolvedValue({ firstName: "A".repeat(300) }) },
        machineIdentityService: { findById: vi.fn() }
      },
      change
    );
    expect(stored.actorName).toHaveLength(PKI_TEXT_COLUMN_MAX_LENGTH);
  });

  test("keeps the change without a name when the name can't be read", async () => {
    const stored = await toStoredCertificateChange(
      {
        userDAL: { findById: vi.fn().mockRejectedValue(new Error("connection terminated")) },
        machineIdentityService: { findById: vi.fn() }
      },
      change
    );
    expect(stored).toEqual({ ...change, actorName: null });
  });

  test("keeps a name recorded earlier instead of reading the current one", async () => {
    const userDAL = { findById: vi.fn() };
    const stored = await toStoredCertificateChange(
      { userDAL, machineIdentityService: { findById: vi.fn() } },
      { ...change, actorName: "Ada Lovelace" }
    );
    expect(stored.actorName).toBe("Ada Lovelace");
    expect(userDAL.findById).not.toHaveBeenCalled();
  });

  test("reads no name for the platform", async () => {
    const userDAL = { findById: vi.fn() };
    const stored = await toStoredCertificateChange(
      { userDAL, machineIdentityService: { findById: vi.fn() } },
      { actorType: ActorType.PLATFORM, actorId: null, via: CertificateChangeVia.AutoRenewal }
    );
    expect(stored.actorName).toBeNull();
    expect(userDAL.findById).not.toHaveBeenCalled();
  });
});

import { FastifyRequest } from "fastify";
import { describe, expect, test, vi } from "vitest";

import { AgentVaultOauthVariableConnectMethod } from "@app/ee/services/agent-vault/agent-vault-enums";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";

import { recordServiceOauthConnected } from "./agent-vault-router-fns";

describe("the audit log of a service's OAuth sign-in", () => {
  test("names the service, how it connected, the issuer and the scopes", async () => {
    const createAuditLog = vi.fn();
    const req = {
      server: { services: { auditLog: { createAuditLog } } },
      auditLogInfo: { ipAddress: "203.0.113.7" },
      actor: { orgId: "org-1" }
    } as unknown as FastifyRequest;

    await recordServiceOauthConnected(req, "project-1", {
      serviceId: "service-1",
      name: "linear",
      method: AgentVaultOauthVariableConnectMethod.SignIn,
      issuer: "https://mcp.linear.app",
      scopes: ["read"]
    });

    expect(createAuditLog).toHaveBeenCalledWith({
      ipAddress: "203.0.113.7",
      orgId: "org-1",
      projectId: "project-1",
      event: {
        type: EventType.AGENT_VAULT_SERVICE_OAUTH_CONNECT,
        metadata: {
          serviceId: "service-1",
          name: "linear",
          method: AgentVaultOauthVariableConnectMethod.SignIn,
          oauthIssuer: "https://mcp.linear.app",
          oauthScopes: ["read"]
        }
      }
    });
  });
});

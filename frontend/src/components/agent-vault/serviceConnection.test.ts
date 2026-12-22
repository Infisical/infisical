import { describe, expect, it } from "vitest";

import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultOauthStatus,
  AgentVaultServiceType,
  AgentVaultVariableReferenceField
} from "@app/hooks/api/agentVault";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import {
  hasOwnConnection,
  OrgConnection,
  orgConnectionOf,
  orgConnectionReasonOf,
  serviceTargetText,
  unavailableReasonOf
} from "./serviceConnection";

const base = {
  id: "service-1",
  name: "linear-mcp",
  description: null,
  createdAt: "2026-10-15T00:00:00.000Z",
  updatedAt: "2026-10-15T00:00:00.000Z"
};

const oauthService = (
  status: AgentVaultOauthStatus,
  overrides: {
    variable?: { id: string; key: string };
    // A variable the caller can't read: the source stays, the variable is left out.
    hiddenVariable?: boolean;
    lastError?: string | null;
  } = {}
) =>
  ({
    ...base,
    type: AgentVaultServiceType.Mcp,
    hostPattern: "mcp.linear.app",
    serverUrl: "https://mcp.linear.app/mcp",
    transport: AgentVaultMcpTransport.StreamableHttp,
    allowedTools: null,
    responseMasking: null,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: overrides.variable || overrides.hiddenVariable ? "variable" : "service",
      memberProvidedFields: [],
      status,
      issuer: "https://mcp.linear.app",
      grantedScopes: ["read"],
      requiredScopes: [],
      expiresAt: null,
      authorizedAt: null,
      lastError: overrides.lastError ?? null,
      variable: overrides.variable
    },
    customHeaders: []
  }) satisfies TAgentVaultService;

const httpService = (
  credential: Extract<TAgentVaultService, { type: AgentVaultServiceType.Http }>["credential"]
) =>
  ({
    ...base,
    type: AgentVaultServiceType.Http,
    hostPattern: "api.github.com,uploads.github.com",
    allowedMethods: null,
    allowedPathPrefixes: null,
    responseMasking: null,
    credential,
    customHeaders: [],
    substitutions: []
  }) satisfies TAgentVaultService;

const bearer = (memberProvidedFields: AgentVaultVariableReferenceField.CredentialValue[]) =>
  httpService({
    type: AgentVaultCredentialType.Bearer,
    headerName: "Authorization",
    headerPrefix: "Bearer",
    memberProvidedFields
  });

describe("orgConnectionOf", () => {
  it("reports an organization OAuth sign-in by its status", () => {
    expect(orgConnectionOf(oauthService(AgentVaultOauthStatus.Connected))).toBe(
      OrgConnection.Connected
    );
    expect(orgConnectionOf(oauthService(AgentVaultOauthStatus.NeedsReauthorization))).toBe(
      OrgConnection.NeedsReauthorization
    );
    expect(orgConnectionOf(oauthService(AgentVaultOauthStatus.NeedsAdditionalScopes))).toBe(
      OrgConnection.MissingScopes
    );
    expect(orgConnectionOf(oauthService(AgentVaultOauthStatus.NotConnected))).toBe(
      OrgConnection.NotConnected
    );
  });

  it("counts a saved organization credential as connected", () => {
    expect(orgConnectionOf(bearer([]))).toBe(OrgConnection.Connected);
  });

  it("has nothing for an admin to connect when each member brings their own or none is added", () => {
    expect(orgConnectionOf(bearer([AgentVaultVariableReferenceField.CredentialValue]))).toBe(
      OrgConnection.EachMember
    );
    expect(orgConnectionOf(httpService({ type: AgentVaultCredentialType.Passthrough }))).toBe(
      OrgConnection.Passthrough
    );
  });
});

describe("orgConnectionReasonOf", () => {
  it("points an OAuth variable's problems to the Variables page", () => {
    const service = oauthService(AgentVaultOauthStatus.NeedsReauthorization, {
      variable: { id: "variable-1", key: "LINEAR_OAUTH" }
    });
    expect(orgConnectionReasonOf(service, orgConnectionOf(service))).toBe(
      "Uses the LINEAR_OAUTH variable. Authorize it again on the Variables page."
    );
  });

  it("sends someone who can't read the variable to whoever can authorize it", () => {
    const service = oauthService(AgentVaultOauthStatus.NeedsReauthorization, {
      hiddenVariable: true
    });
    expect(orgConnectionReasonOf(service, orgConnectionOf(service))).toBe(
      "Uses an OAuth variable that needs authorizing again. Ask someone who can manage variables to authorize it."
    );
  });

  it("shows the provider's error when it gave one", () => {
    const service = oauthService(AgentVaultOauthStatus.NeedsReauthorization, {
      lastError: "The refresh token was revoked."
    });
    expect(orgConnectionReasonOf(service, orgConnectionOf(service))).toBe(
      "The refresh token was revoked."
    );
  });

  it("explains nothing for a working connection", () => {
    const service = oauthService(AgentVaultOauthStatus.Connected);
    expect(orgConnectionReasonOf(service, orgConnectionOf(service))).toBeUndefined();
  });
});

describe("unavailableReasonOf", () => {
  it("sends an admin to All services, where Edit service is", () => {
    const service = oauthService(AgentVaultOauthStatus.NotConnected);
    expect(unavailableReasonOf(service, true)).toBe(
      "No one has signed in for the organization yet. Edit it under All resources > Services to sign in."
    );
  });

  it("gives someone who can't manage services no steps they can't take", () => {
    const service = oauthService(AgentVaultOauthStatus.NotConnected);
    expect(unavailableReasonOf(service, false)).not.toMatch(/Edit/);
  });
});

describe("serviceTargetText", () => {
  it("drops the scheme from an MCP server and lists every host of an HTTP service", () => {
    expect(serviceTargetText(oauthService(AgentVaultOauthStatus.Connected))).toBe(
      "mcp.linear.app/mcp"
    );
    expect(serviceTargetText(bearer([]))).toBe("api.github.com, uploads.github.com");
  });
});

describe("hasOwnConnection", () => {
  const withOwnSignIn = (isConfigured: boolean, status: AgentVaultOauthStatus | null) => ({
    ...bearer([AgentVaultVariableReferenceField.CredentialValue]),
    personalValues: {
      isConfigured,
      fields: [
        {
          field: AgentVaultVariableReferenceField.CredentialValue as const,
          isSet: status !== null,
          updatedAt: null,
          variableReferences: [],
          oauth: status && {
            status,
            issuer: "https://idp.example.com",
            grantedScopes: [],
            requiredScopes: [],
            expiresAt: null,
            authorizedAt: null,
            lastError: null
          }
        }
      ]
    }
  });

  it("is false before the caller has connected", () => {
    expect(hasOwnConnection(withOwnSignIn(false, null))).toBe(false);
  });

  it("is true for a saved sign-in that needs renewing, so it can still be disconnected", () => {
    expect(hasOwnConnection(withOwnSignIn(false, AgentVaultOauthStatus.NeedsReauthorization))).toBe(
      true
    );
  });

  it("is true for a working connection", () => {
    expect(hasOwnConnection(withOwnSignIn(true, AgentVaultOauthStatus.Connected))).toBe(true);
  });

  it("is false for a service the caller has no values on", () => {
    expect(hasOwnConnection(bearer([]))).toBe(false);
  });
});

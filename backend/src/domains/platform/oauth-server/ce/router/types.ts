import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";

import type { TMcpAccessService } from "../services/mcp-access/service";
import type { TOauthAuthorizationService } from "../services/oauth-authorization/service";
import type { TOauthClientService } from "../services/oauth-clients/service";
import type { TOauthTokenExchangeService } from "../services/oauth-token-exchange/service";
import type { TOauthTokenService } from "../services/oauth-tokens/service";

// What the routes need, handed in where the router is mounted. Routes never read from server.services.
export type TOauthRouterDeps = {
  oauthClientService: TOauthClientService;
  oauthAuthorizationService: TOauthAuthorizationService;
  oauthTokenService: TOauthTokenService;
  oauthTokenExchangeService: TOauthTokenExchangeService;
  auditLogRecorderService: TAuditLogRecorderService;
  // Exists only once the server's services do. Consent and token exchange record audit events in the org the client
  // was granted, which can differ from the session's, and an exchange has no request actor at all.
  actorContextService: Pick<TActorContextService<TActorContext>, "forPrincipal">;
};

export type TMcpConnectionRouterDeps = {
  mcpAccessService: TMcpAccessService;
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TOauthServerMetadataRouterDeps = {
  oauthAuthorizationService: TOauthAuthorizationService;
};

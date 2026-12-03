import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";

import type { TOauthAuthorizationService } from "../services/oauth-authorization/service";
import type { TOauthClientService } from "../services/oauth-clients/service";

// What the routes need, handed in where the router is mounted. Routes never read from server.services.
export type TOauthRouterDeps = {
  oauthClientService: TOauthClientService;
  oauthAuthorizationService: TOauthAuthorizationService;
  auditLogRecorderService: TAuditLogRecorderService;
  // The audit-capable builder, which exists only once the server's services do. Consent and token exchange record on a
  // context for the org the client was granted, which can differ from the session's, and an exchange has no request
  // actor at all.
  actorContextService: Pick<TActorContextService<TActorContext>, "forPrincipal">;
};

export type TMcpConnectionRouterDeps = {
  oauthAuthorizationService: TOauthAuthorizationService;
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TOauthServerMetadataRouterDeps = {
  oauthAuthorizationService: Pick<TOauthAuthorizationService, "getServerUrls">;
};

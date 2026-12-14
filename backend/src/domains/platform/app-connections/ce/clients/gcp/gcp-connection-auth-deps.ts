import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { TCipherPairSource } from "../../models/app-connection-credential-cipher";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";

// Impersonation reads our own service account from instance config. WIF signs a token and caches GCP's access
// token in the connection's credentials.
export type TGcpConnectionAuthDeps = {
  connectionAccessService: TRefreshedCredentialsWriter;
  kmsDataKeyService: TCipherPairSource;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  instanceConfigService: Pick<TInstanceConfigService, "getOverridableEnv">;
};

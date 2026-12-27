import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import { TCmekCryptoService } from "../services/cmek-crypto/service";
import { TCmekKeysService } from "../services/cmek-keys/service";

// Passed in at mount. Routes never read from server.services.
type TCmekRouterRecorderDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

export type TCmekKeysRouterDeps = TCmekRouterRecorderDeps & {
  cmekKeysService: TCmekKeysService;
  // SITE_URL: the host in a key's JWKS URL. Without it keys report no URL.
  siteUrl: string | undefined;
};

export type TCmekCryptoRouterDeps = TCmekRouterRecorderDeps & {
  cmekCryptoService: TCmekCryptoService;
};

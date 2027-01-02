import { describe, expectTypeOf, test } from "vitest";

import type { IdentityAuthMethod, ProjectType, SecretFolderRole } from "@app/db/schemas";
import type { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import type { EnforcementLevel } from "@app/domains/platform/approvals/ce/module";
import type { UserAgentType } from "@app/domains/platform/audit-log-core/ce/module";
import type { TSettableAuthMethod } from "@app/domains/platform/resource-auth/ce/module";
import type * as Catalog from "@app/domains/platform/telemetry-core/ce/module";
import type {
  AgentVaultCredentialType,
  AgentVaultMemberType,
  AgentVaultServiceType,
  AgentVaultTrafficPolicy
} from "@app/ee/services/agent-vault/agent-vault-enums";
import type { PamSessionEndReason } from "@app/ee/services/pam/pam-enums";
import type { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import type {
  SecretScanningDataSource,
  SecretScanningFindingStatus,
  SecretScanningScanType
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";
import type { AuthMethod } from "@app/lib/auth/actor-types";
import type { SecretSharingAccessType } from "@app/lib/types";
import type { CertificateIssuanceOperation } from "@app/services/certificate-common/certificate-constants";
import type { ObjectStorageType } from "@app/services/object-storage/object-storage-types";
import type { WebhookType } from "@app/services/webhook/webhook-types";

// Telemetry Core lists other modules' values as literals, since it can't import them. These fail the type check when a
// value is added there and not here.
describe("telemetry catalog", () => {
  test("should list every value of the enums it can't import", () => {
    expectTypeOf<Catalog.TTelemetryIdentityAuthMethod>().toEqualTypeOf<`${IdentityAuthMethod}`>();
    expectTypeOf<Catalog.TTelemetryProjectType>().toEqualTypeOf<`${ProjectType}`>();
    expectTypeOf<Catalog.TTelemetryFolderRole>().toEqualTypeOf<`${SecretFolderRole}`>();
    expectTypeOf<Catalog.TTelemetryAppConnection>().toEqualTypeOf<`${AppConnectionProvider}`>();
    expectTypeOf<Catalog.TTelemetryEnforcementLevel>().toEqualTypeOf<`${EnforcementLevel}`>();
    expectTypeOf<Catalog.TTelemetryAgentVaultCredentialType>().toEqualTypeOf<`${AgentVaultCredentialType}`>();
    expectTypeOf<Catalog.TTelemetryAgentVaultMemberType>().toEqualTypeOf<`${AgentVaultMemberType}`>();
    expectTypeOf<Catalog.TTelemetryAgentVaultServiceType>().toEqualTypeOf<`${AgentVaultServiceType}`>();
    expectTypeOf<Catalog.TTelemetryAgentVaultTrafficPolicy>().toEqualTypeOf<`${AgentVaultTrafficPolicy}`>();
    expectTypeOf<Catalog.TTelemetryPamSessionEndReason>().toEqualTypeOf<`${PamSessionEndReason}`>();
    expectTypeOf<Catalog.TTelemetrySecretRotation>().toEqualTypeOf<`${SecretRotation}`>();
    expectTypeOf<Catalog.TTelemetrySecretScanningDataSource>().toEqualTypeOf<`${SecretScanningDataSource}`>();
    expectTypeOf<Catalog.TTelemetrySecretScanningFindingStatus>().toEqualTypeOf<`${SecretScanningFindingStatus}`>();
    expectTypeOf<Catalog.TTelemetrySecretScanningScanType>().toEqualTypeOf<`${SecretScanningScanType}`>();
    expectTypeOf<Catalog.TTelemetrySecretSharingAccessType>().toEqualTypeOf<`${SecretSharingAccessType}`>();
    expectTypeOf<Catalog.TTelemetryCertificateIssuanceOperation>().toEqualTypeOf<`${CertificateIssuanceOperation}`>();
    expectTypeOf<Catalog.TTelemetryObjectStorageType>().toEqualTypeOf<`${ObjectStorageType}`>();
    expectTypeOf<Catalog.TTelemetryWebhookType>().toEqualTypeOf<`${WebhookType}`>();
    expectTypeOf<Catalog.TTelemetryResourceAuthMethod>().toEqualTypeOf<`${TSettableAuthMethod}`>();
    expectTypeOf<Catalog.TTelemetryChannel>().toEqualTypeOf<`${UserAgentType}`>();
    expectTypeOf<Catalog.TTelemetryUserAuthMethod>().toEqualTypeOf<`${AuthMethod}`>();
  });
});

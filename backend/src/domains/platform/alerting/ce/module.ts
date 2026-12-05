import { TDbClient } from "@app/db";
import { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import type { TDomainMailer } from "@app/domains/lib/mail";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type {
  TChatDeliveryService,
  TSlackIntegrationService,
  TWorkflowIntegrationService
} from "@app/domains/platform/workflow-integrations/ce/module";

import {
  TAlertEmailDomainLookup,
  TAlertGroupMemberLookup,
  TAlertMembershipLookup,
  TAlertProjectLookup,
  TAlertUserDirectory
} from "./services/dependencies";

export * from "./models/enums";
export { Alert } from "./models/alert";
export type { TAlertRecord } from "./models/alert";
export type { TChannelRecipient } from "./models/alert-channel";
export type { TAlertItem, TAlertPayload, TAlertSeverity } from "./models/alert-payload";
export { AlertMessageUpdateFailedEventV1 } from "./models/alert-events";
export type {
  TAlertContext,
  TAlertEventDefinition,
  TAlertEventRef,
  TAlertFilters,
  TAlertFilterValue,
  TAlertMessageResolution,
  TAlertMessageResolver,
  TAlertPermissionInput,
  TAlertRecipientPolicy,
  TAlertTelemetryEvent,
  TAlertTelemetryInput,
  TAlreadyAlertedFilter,
  TDeliveredTarget,
  TEventAlertProvider,
  TFindEventTargetsInput,
  TFindScheduledTargetsInput,
  TResourceAlertProvider,
  TScheduledAlertProvider
} from "./services/dependencies";
export type { TAlertProviderRegistry } from "./services/provider-registry/registry";
export type {
  TAlertChannelInput,
  TAlertChannelView,
  TAlertService,
  TAlertView,
  TChannelRecipientInput
} from "./services/alerts/service";
export type {
  TAlertLifecycleService,
  TAlertLifecycleTransaction,
  TPreparedAlert
} from "./services/alert-lifecycle/service";
export type { TAlertRecipientService, TAlertRecipientTransaction } from "./services/alert-recipients/service";
export type { TAlertDispatchService } from "./services/alert-dispatch/service";
export type { TAlertChannelTestService } from "./services/alert-channel-test/service";

export type TAlertingConfig = {
  siteUrl: string | undefined;
  isCloud: boolean;
  isDevelopmentMode: boolean;
  isSecondaryInstance: boolean;
  isTelemetryEnabled: boolean;
  // ALERT_WEBHOOK_ALLOW_HTTP: lets webhook channels use http:// URLs.
  allowHttpWebhooks: boolean;
  // ALERT_WEBHOOK_ALLOW_INTERNAL_IP: lets webhook channels reach private addresses.
  allowInternalIpWebhooks: boolean;
};

export type TAlertingDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  queue: TDomainQueue;
  cronJob: TDomainCron;
  mailer: Pick<TDomainMailer, "sendMail">;
  config: TAlertingConfig;
  eventEmitterService: TEventEmitterService;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  // The slack-app channel needs the org's Settings Read; every other permission is the provider's.
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  workflowIntegrationService: Pick<TWorkflowIntegrationService, "findInOrg">;
  slackIntegrationService: Pick<TSlackIntegrationService, "assertCanRead">;
  chatDeliveryService: Pick<TChatDeliveryService, "post" | "update">;
  userService: TAlertUserDirectory;
  membershipService: TAlertMembershipLookup;
  groupMemberService: TAlertGroupMemberLookup;
  projectsService: TAlertProjectLookup;
  emailDomainService: TAlertEmailDomainLookup;
};

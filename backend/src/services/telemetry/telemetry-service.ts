import { requestContext } from "@fastify/request-context";
import { isAxiosError } from "axios";
import { PostHog } from "posthog-node";
import { v5 as uuidv5 } from "uuid";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { InstanceType, PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TEmailDomainDALFactory } from "@app/ee/services/email-domain/email-domain-dal";
import { EmailDomainStatus } from "@app/ee/services/email-domain/email-domain-types";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import {
  isTelemetryEnabled as isOtelMetricsEnabled,
  ProductAnalyticsDropReason,
  recordProductAnalyticsBacklogMetric,
  recordProductAnalyticsDroppedMetric,
  recordProductAnalyticsPublishedMetric
} from "@app/lib/telemetry/metrics";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import {
  buildHubSpotFirstTouchFields,
  buildHubSpotSignupSurveyFields,
  isWithinSignupSurveyWindow,
  MarketingConsent,
  maySendSignupIpAddress,
  resolveSignupPageUri,
  TSignupFirstTouch
} from "./signup-attribution";
import {
  HubSpotSignupMethod,
  PostHogEventTypes,
  SignupAttributionType,
  TPostHogEvent,
  TSecretModifiedEvent
} from "./telemetry-types";

export const TELEMETRY_SECRET_PROCESSED_KEY = "telemetry-secret-processed";
export const TELEMETRY_SECRET_OPERATIONS_KEY = "telemetry-secret-operations";

export const POSTHOG_AGGREGATED_EVENTS = [
  PostHogEventTypes.SecretPulled,
  PostHogEventTypes.MachineIdentityLogin,
  PostHogEventTypes.IssueCert,
  PostHogEventTypes.SignCert,
  PostHogEventTypes.PkiSyncExecuted,
  PostHogEventTypes.CertificateRequestCreated,
  PostHogEventTypes.CmekEncrypt,
  PostHogEventTypes.CmekDecrypt,
  PostHogEventTypes.AgentVaultSessionLogChunkAccepted,
  PostHogEventTypes.SecretScanningScanCompleted
];

// Properties that should be used as additional grouping dimensions during aggregation.
// Instead of being histogram'd (e.g. {"netscaler": 2}), these properties are included
// in the grouping key so each unique value produces its own aggregated event with the
// property as a flat string — enabling clean PostHog breakdowns.
const AGGREGATION_BREAKDOWN_DIMENSIONS: Partial<Record<PostHogEventTypes, string[]>> = {
  [PostHogEventTypes.PkiSyncExecuted]: ["projectId", "destination"],
  [PostHogEventTypes.CertificateRequestCreated]: ["projectId"],
  [PostHogEventTypes.IssueCert]: ["projectId", "enrollmentType", "operation"],
  [PostHogEventTypes.AgentVaultSessionLogChunkAccepted]: ["storageType"],
  [PostHogEventTypes.SecretScanningScanCompleted]: ["type", "scanType"]
};

// Bucket configuration
const TELEMETRY_BUCKET_COUNT = 30;
const TELEMETRY_BUCKET_NAMES = Array.from(
  { length: TELEMETRY_BUCKET_COUNT },
  (_, i) => `bucket-${i.toString().padStart(2, "0")}`
);

const TELEMETRY_EVENT_STREAM_PAGE_SIZE = 1_000;
const TELEMETRY_YIELD_EVERY = 500;
const TELEMETRY_DISTINCT_PAYLOADS_HELD = 5_000;
const TELEMETRY_EVENT_STREAM_COLLECT_CEILING = 50_000;
const TELEMETRY_EVENT_STREAM_MAX_ENTRIES = 100_000;
const TELEMETRY_EVENT_STREAM_RETENTION_MS = 60 * 60 * 1000;
const TELEMETRY_EVENT_STREAM_KEY_TTL_SECONDS = 2 * 60 * 60;
const BUCKET_CONCURRENCY = 4;
const TELEMETRY_AGGREGATED_EVENT_ID_NAMESPACE = "b8c18b9f-79c8-4c8b-8a88-27c30fc54979";

const ORG_GROUP_PROPERTIES_BATCH_SIZE = 1000;
// A range client holds one range: at most one event per collected entry, plus one groupIdentify per org.
const TELEMETRY_RANGE_CLIENT_MAX_QUEUE_SIZE = TELEMETRY_EVENT_STREAM_COLLECT_CEILING * 2;
const TELEMETRY_POSTHOG_MAX_BATCH_SIZE = 1_000;
// Refusals in a row, with no range delivered in between, after which PostHog is taken to be down and the run stops
// starting new ranges.
const TELEMETRY_REFUSALS_BEFORE_HALT = 3;
// Runs that delivered other ranges but had this one refused with an error no retry can fix (a 4xx other than 408 and
// 429), after which the range is dropped so it stops blocking its shard. Network errors, 5xx, 408 and 429 never count,
// and neither do runs that delivered nothing, so neither an outage nor a flaky PostHog ever drops a range.
const TELEMETRY_RANGE_MAX_REFUSED_RUNS = 5;
const TELEMETRY_POSTHOG_EVENT_SIZE_WARN_BYTES = 512 * 1024;
// How far past the run's deadline an upload may still finish. Has to stay under the cron's margin before the next
// fire, or the next run starts on a shard this one is still publishing.
const TELEMETRY_FLUSH_GRACE_MS = 10 * 1000;

type AggregatedEventData = Record<string, unknown>;
type SingleEventData = {
  distinctId: string;
  event: string;
  properties: unknown;
  organizationId: string;
  organizationName?: string;
};
type TAggregationGroup = {
  distinctId: string;
  organizationId?: string;
  organizationName?: string;
  breakdownValues: Record<string, string>;
  properties: AggregatedEventData & { count: number };
  numberOfSecretsByChannel?: Record<string, number>;
};
type TRefusedRange = {
  eventType: string;
  bucketId: string;
  endId: string;
  collected: number;
  permanent: boolean;
};
type TAggregationRun = {
  orgsIdentifyAttempted: Set<string>;
  deadlineAt: number;
  refusedRanges: TRefusedRange[];
  timedOutRanges: number;
  deliveredRanges: number;
  refusalsSinceDelivery: number;
  halted: boolean;
  shardsLeftUndrained: number;
};

class RangeNotDeliveredError extends Error {
  constructor(
    public readonly reason: "refused" | "timed-out",
    message: string,
    public readonly range?: { endId: string; collected: number; permanent: boolean }
  ) {
    super(message);
    this.name = "RangeNotDeliveredError";
  }
}

// The SDK raises PostHogFetchHttpError with the response status; network errors carry none. Mirrors the SDK's own
// isPostHogFetchRetryableError, so only a refusal the SDK would not retry counts as permanent.
const isPermanentRefusal = (error: unknown) => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
};

export type TTelemetryServiceFactory = ReturnType<typeof telemetryServiceFactory>;
export type TTelemetryServiceFactoryDep = {
  instanceConfigService: TInstanceConfigService;
  keyStore: Pick<
    TKeyStoreFactory,
    | "incrementBy"
    | "getItemPrimary"
    | "setItemWithExpiry"
    | "setItemWithExpiryNX"
    | "deleteItem"
    | "deleteItemIfValue"
    | "setExpiry"
    | "streamAdd"
    | "streamRange"
    | "streamTrim"
    | "streamLength"
  >;
  licenseService: TLicenseService;
  orgDAL: Pick<TOrgDALFactory, "findOrgById">;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "find">;
};

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const settleCapturedEvents = yieldToEventLoop;

const getBucketForDistinctId = (distinctId: string): string => {
  // Use SHA-256 hash for consistent distribution
  const hash = crypto.nativeCrypto.createHash("sha256").update(distinctId).digest("hex");

  // Take first 8 characters and convert to number for better distribution
  const hashNumber = parseInt(hash.substring(0, 8), 16);
  const bucketIndex = hashNumber % TELEMETRY_BUCKET_COUNT;

  return TELEMETRY_BUCKET_NAMES[bucketIndex];
};

const getTelemetryEventStreamKey = (event: string, distinctId: string): string =>
  KeyStorePrefixes.TelemetryAggregatedEventStream(event, getBucketForDistinctId(distinctId));

export enum DeploymentType {
  USCloud = "us-cloud",
  EUCloud = "eu-cloud",
  Dedicated = "dedicated",
  SelfHosted = "self-hosted"
}

/**
 * Computes the deployment type based on the instance type and environment configuration.
 * - US Cloud: instanceType is Cloud and INTERNAL_REGION is "us" (or unset, defaults to US)
 * - EU Cloud: instanceType is Cloud and INTERNAL_REGION is "eu"
 * - Dedicated: INFISICAL_DEDICATED is true
 * - Self-Hosted: everything else
 */
const getDeploymentType = (
  instanceType: InstanceType,
  appConfig: { INFISICAL_CLOUD: boolean; INFISICAL_DEDICATED: boolean; INTERNAL_REGION?: string }
) => {
  if (instanceType === InstanceType.Cloud) {
    return appConfig.INTERNAL_REGION === "eu" ? DeploymentType.EUCloud : DeploymentType.USCloud;
  }
  if (appConfig.INFISICAL_DEDICATED) {
    return DeploymentType.Dedicated;
  }
  return DeploymentType.SelfHosted;
};

export const telemetryServiceFactory = ({
  instanceConfigService,
  keyStore,
  licenseService,
  orgDAL,
  emailDomainDAL
}: TTelemetryServiceFactoryDep) => {
  const appCfg = getConfig();

  let instanceIdPromise: Promise<string | undefined> | undefined;
  const getInstanceId = (): Promise<string | undefined> => {
    if (appCfg.INFISICAL_CLOUD) return Promise.resolve(undefined);
    if (!instanceIdPromise) {
      instanceIdPromise = instanceConfigService
        .getSettings()
        .then(({ instanceId }) => instanceId)
        .catch(() => {
          instanceIdPromise = undefined;
          return undefined;
        });
    }
    return instanceIdPromise;
  };

  if (appCfg.isProductionMode && !appCfg.TELEMETRY_ENABLED) {
    // eslint-disable-next-line
    console.log(`
To improve, Infisical collects telemetry data about general usage.
This helps us understand how the product is doing and guide our product development to create the best possible platform; it also helps us demonstrate growth as we support Infisical as open-source software.
To opt into telemetry, you can set "TELEMETRY_ENABLED=true" within the environment variables.
`);
  }

  const postHog = appCfg.TELEMETRY_ENABLED
    ? new PostHog(appCfg.POSTHOG_PROJECT_API_KEY, { host: appCfg.POSTHOG_HOST })
    : undefined;

  // Each range is published through a client of its own, so every error that client reports belongs to that range.
  // The shared client also carries live events, identify calls and other crons, whose failures say nothing about a
  // range. flushInterval 0 leaves no timer behind, so a client is simply dropped after its range.
  const createRangeClient = () =>
    new PostHog(appCfg.POSTHOG_PROJECT_API_KEY, {
      host: appCfg.POSTHOG_HOST,
      flushAt: TELEMETRY_POSTHOG_MAX_BATCH_SIZE,
      flushInterval: 0,
      maxBatchSize: TELEMETRY_POSTHOG_MAX_BATCH_SIZE,
      maxQueueSize: TELEMETRY_RANGE_CLIENT_MAX_QUEUE_SIZE
    });

  // used for email marketting email sending purpose
  const sendLoopsEvent = async (email: string, firstName?: string, lastName?: string) => {
    if (appCfg.isProductionMode && appCfg.LOOPS_API_KEY) {
      try {
        await request.post(
          "https://app.loops.so/api/v1/events/send",
          {
            eventName: "Sign Up",
            email,
            firstName,
            lastName
          },
          {
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${appCfg.LOOPS_API_KEY}`
            }
          }
        );
      } catch (error) {
        logger.error(error);
      }
    }
  };

  // HubSpot signup tracking, and the attribution data collected for it, only runs on Infisical Cloud.
  const isHubSpotSignupTrackingEnabled = () => {
    const { instanceType } = licenseService.getInstanceEntitlements();
    return Boolean(
      appCfg.isProductionMode &&
      instanceType === InstanceType.Cloud &&
      appCfg.HUBSPOT_PORTAL_ID &&
      appCfg.HUBSPOT_SIGNUP_FORM_ID
    );
  };

  // The attribution added on top of the basic signup submission (first touch, signup page, IP address, survey
  // answer) follows the telemetry setting, so turning telemetry off stops it.
  const isHubSpotSignupAttributionEnabled = () => appCfg.TELEMETRY_ENABLED && isHubSpotSignupTrackingEnabled();

  // HubSpot can echo the submitted fields back in an error response, so only the status and code are logged.
  const describeHubSpotError = (error: unknown) =>
    isAxiosError(error)
      ? { status: error.response?.status, code: error.code }
      : { message: error instanceof Error ? error.message : String(error) };

  const submitHubSpotForm = async (
    formId: string,
    fields: { name: string; value: string }[],
    context: Record<string, string>
  ) => {
    await request.post(
      `https://api.hsforms.com/submissions/v3/integration/submit/${appCfg.HUBSPOT_PORTAL_ID}/${formId}`,
      { fields, context },
      { headers: { "Content-Type": "application/json" } }
    );
  };

  const sendHubSpotSignupEvent = async ({
    email,
    signupMethod,
    firstName,
    lastName,
    hubspotUtk,
    firstTouch,
    signupPageUri,
    ipAddress,
    marketingConsent
  }: {
    email: string;
    signupMethod: HubSpotSignupMethod;
    firstName?: string;
    lastName?: string;
    hubspotUtk?: string;
    firstTouch?: TSignupFirstTouch;
    signupPageUri?: string;
    ipAddress?: string;
    marketingConsent: MarketingConsent;
  }) => {
    if (isHubSpotSignupTrackingEnabled()) {
      try {
        const siteUrl = appCfg.SITE_URL || "https://app.infisical.com";
        const withAttribution = isHubSpotSignupAttributionEnabled() && marketingConsent !== MarketingConsent.Denied;
        const fields: { name: string; value: string }[] = [
          { name: "email", value: email },
          { name: "signup_method", value: signupMethod },
          ...(withAttribution ? buildHubSpotFirstTouchFields(firstTouch) : [])
        ];

        const optionalFields: Record<string, string | undefined> = {
          firstname: firstName,
          lastname: lastName
        };

        for (const [name, value] of Object.entries(optionalFields)) {
          if (value) fields.push({ name, value });
        }

        const context: Record<string, string> = {
          pageUri: (withAttribution && resolveSignupPageUri(signupPageUri, siteUrl)) || `${siteUrl}/signup`,
          pageName: "App Signup"
        };

        // Include the HubSpot tracking cookie to link this submission
        // to the visitor's browsing session for proper attribution
        if (hubspotUtk && marketingConsent !== MarketingConsent.Denied) {
          context.hutk = hubspotUtk;
        }

        if (withAttribution && ipAddress && maySendSignupIpAddress(marketingConsent, Boolean(firstTouch))) {
          context.ipAddress = ipAddress;
        }

        await submitHubSpotForm(appCfg.HUBSPOT_SIGNUP_FORM_ID as string, fields, context);
      } catch (error) {
        logger.error(describeHubSpotError(error), "Failed to send HubSpot signup event");
      }
    }
  };

  /**
   * Sends the signup "how did you hear about us" answer to HubSpot. The answer arrives after the signup
   * submission, so it goes to its own survey form, and HubSpot adds it to the same contact by email.
   */
  const sendHubSpotSignupAttribution = async ({
    userId,
    email,
    userCreatedAt,
    attributionSource,
    attributionType,
    ipAddress,
    marketingConsent,
    hasFirstTouch
  }: {
    userId: string;
    email: string;
    userCreatedAt: Date;
    attributionSource: string;
    attributionType: SignupAttributionType;
    ipAddress?: string;
    marketingConsent: MarketingConsent;
    hasFirstTouch: boolean;
  }) => {
    const surveyFormId = appCfg.HUBSPOT_SIGNUP_SURVEY_FORM_ID;
    if (!surveyFormId || !isHubSpotSignupAttributionEnabled() || !isWithinSignupSurveyWindow(userCreatedAt)) return;

    const fields = buildHubSpotSignupSurveyFields({ email, attributionSource, attributionType });
    if (!fields) return;

    try {
      const siteUrl = appCfg.SITE_URL || "https://app.infisical.com";
      const context: Record<string, string> = {
        pageUri: `${siteUrl}/signup`,
        pageName: "App Signup Survey"
      };
      if (ipAddress && maySendSignupIpAddress(marketingConsent, hasFirstTouch)) context.ipAddress = ipAddress;

      await submitHubSpotForm(surveyFormId, fields, context);
    } catch (error) {
      logger.error(describeHubSpotError(error), `Failed to send HubSpot signup attribution [userId=${userId}]`);
    }
  };

  const getOrgGroupProperties = async (orgId: string, orgName?: string): Promise<Record<string, unknown>> => {
    const properties: Record<string, unknown> = {};
    if (orgName) {
      properties.name = orgName;
    }

    const { instanceType } = licenseService.getInstanceEntitlements();
    properties.is_cloud = instanceType === InstanceType.Cloud;
    properties.instance_type = instanceType;
    properties.deployment_type = getDeploymentType(instanceType, appCfg);
    if (appCfg.INTERNAL_REGION) {
      properties.region = appCfg.INTERNAL_REGION;
    }

    try {
      const org = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));
      if (org) {
        if (!properties.name) {
          properties.name = org.name;
        }
        properties.created_at = org.createdAt.toISOString();
      }
    } catch (error) {
      logger.error(error, "Failed to fetch org details for PostHog group properties");
    }

    try {
      const [plan, seatUsage] = await Promise.all([licenseService.getPlan(orgId), licenseService.getSeatUsage(orgId)]);
      properties.plan = plan.slug ?? "free";
      properties.seat_count = seatUsage.membersUsed;
      properties.has_secret_scanning = plan.has(PlanFeature.SecretScanning);
    } catch (error) {
      logger.error(error, "Failed to fetch org plan for PostHog group properties");
    }

    try {
      const verifiedDomains = await emailDomainDAL.find({ orgId, status: EmailDomainStatus.Verified });
      if (verifiedDomains.length > 0) {
        properties.domain = verifiedDomains[0].domain;
      }
    } catch (error) {
      logger.error(error, "Failed to fetch org domain for PostHog group properties");
    }

    return properties;
  };

  const sendPostHogEvents = async (event: TPostHogEvent) => {
    if (!appCfg.INFISICAL_CLOUD && postHog) {
      if (
        [
          PostHogEventTypes.SecretPulled,
          PostHogEventTypes.SecretCreated,
          PostHogEventTypes.SecretDeleted,
          PostHogEventTypes.SecretUpdated
        ].includes(event.event)
      ) {
        try {
          await keyStore.incrementBy(
            TELEMETRY_SECRET_PROCESSED_KEY,
            (event as TSecretModifiedEvent).properties.numberOfSecrets
          );
          await keyStore.incrementBy(TELEMETRY_SECRET_OPERATIONS_KEY, 1);
        } catch (error) {
          logger.error(error, "Failed to increment telemetry secret counters in Redis");
        }
      }
    }

    if (!postHog) return;

    // Per-event deduplication: only the first caller within the TTL window proceeds.
    // Used to throttle read/poll-heavy events (e.g. Audit Logs Viewed) so a single
    // actor generates at most one event per window while still being marked active.
    // Placed after the `!postHog` guard so instances with telemetry disabled never
    // touch Redis.
    if (event.dedup) {
      try {
        const wasSet = await keyStore.setItemWithExpiryNX(event.dedup.key, event.dedup.ttlSeconds, "1");
        if (!wasSet) return;
      } catch (error) {
        logger.error(error, `Failed to check telemetry dedup cache for event=${event.event}`);
      }
    }

    // Resolve org name: prefer explicit value, fall back to request context
    const resolvedOrgName = event.organizationName ?? requestContext.get(RequestContextKey.OrgName);
    const eventProperties = event.channel ? { ...event.properties, channel: event.channel } : event.properties;

    if (POSTHOG_AGGREGATED_EVENTS.includes(event.event)) {
      await keyStore.streamAdd(
        getTelemetryEventStreamKey(event.event, event.distinctId),
        "*",
        {
          data: JSON.stringify({
            distinctId: event.distinctId,
            event: event.event,
            properties: eventProperties,
            organizationId: event.organizationId,
            ...(resolvedOrgName ? { organizationName: resolvedOrgName } : {})
          })
        },
        TELEMETRY_EVENT_STREAM_MAX_ENTRIES,
        TELEMETRY_EVENT_STREAM_KEY_TTL_SECONDS
      );
    } else {
      // Skip groupIdentify entirely when the event is marked anonymous.
      //
      // posthog-node implements `groupIdentify` as a regular capture of a
      // `$groupidentify` event keyed by the supplied `distinctId`. For an
      // anonymous-share viewer of an org-scoped share, that `distinctId`
      // is the synthesised `anonymous-<share hash>` value, so calling
      // groupIdentify here would create exactly the per-share person
      // record we are trying to suppress — defeating the
      // `$process_person_profile: false` flag we set on the explicit
      // capture below. Org-level attribution on the captured event itself
      // is still preserved via the `groups` field, so analytics that
      // slice by organization continue to work; only the periodic refresh
      // of the org's group properties is skipped on this code path.
      // Authenticated events for the same org refresh those properties
      // frequently anyway, so there is no analytical loss.
      if (event.organizationId && !event.anonymous) {
        const orgId = event.organizationId;
        // Dedup groupIdentify: only fire once per org per hour to avoid redundant DB/API calls
        const groupIdentifyCacheKey = KeyStorePrefixes.TelemetryGroupIdentify(orgId);
        void keyStore
          .setItemWithExpiryNX(groupIdentifyCacheKey, KeyStoreTtls.TelemetryGroupIdentifyInSeconds, "1")
          .then((wasSet) => {
            if (wasSet) {
              return getOrgGroupProperties(orgId, resolvedOrgName).then((groupProperties) => {
                postHog.groupIdentify({
                  groupType: "organization",
                  groupKey: orgId,
                  properties: groupProperties,
                  distinctId: event.distinctId
                });
              });
            }
            return undefined;
          })
          .catch((error) => {
            logger.error(error, "Failed to identify PostHog organization");
          });
      }
      // When `anonymous` is set, we still record the event but instruct
      // PostHog not to create or update a person record for the synthesised
      // distinctId. This prevents per-request distinctIds (e.g. the
      // `anonymous-<share hash>` keys used by unauthenticated public secret
      // shares) from inflating the person count while preserving event
      // counts, funnels, and breakdowns.
      const instanceId = await getInstanceId();
      const baseProperties = event.anonymous ? { ...eventProperties, $process_person_profile: false } : eventProperties;
      const properties = instanceId ? { ...baseProperties, instanceId } : baseProperties;

      postHog.capture({
        event: event.event,
        distinctId: event.distinctId,
        properties,
        ...(event.organizationId ? { groups: { organization: event.organizationId } } : {})
      });
    }
  };

  // occurrences: how many identical events these properties stand for.
  const foldEventProperties = (
    target: AggregatedEventData,
    properties: unknown,
    occurrences: number,
    excludeKeys: string[]
  ) => {
    if (!properties) return;
    const aggregatedData = target;

    for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
      // eslint-disable-next-line no-continue
      if (excludeKeys.includes(key)) continue;

      if (Array.isArray(value)) {
        const existingCounts =
          aggregatedData[key] && typeof aggregatedData[key] === "object" && aggregatedData[key]?.constructor === Object
            ? (aggregatedData[key] as Record<string, number>)
            : {};

        value.forEach((item) => {
          const itemKey = typeof item === "object" ? JSON.stringify(item) : String(item);
          existingCounts[itemKey] = (existingCounts[itemKey] || 0) + occurrences;
        });

        aggregatedData[key] = existingCounts;
      } else if (typeof value === "object" && value?.constructor === Object) {
        const existingCounts =
          aggregatedData[key] && typeof aggregatedData[key] === "object" && aggregatedData[key]?.constructor === Object
            ? (aggregatedData[key] as Record<string, number>)
            : {};

        Object.values(value).forEach((fieldValue) => {
          const valueKey = typeof fieldValue === "object" ? JSON.stringify(fieldValue) : String(fieldValue);
          existingCounts[valueKey] = (existingCounts[valueKey] || 0) + occurrences;
        });
        aggregatedData[key] = existingCounts;
      } else if (typeof value === "number") {
        aggregatedData[key] = ((aggregatedData[key] as number) || 0) + value * occurrences;
      } else if (value !== undefined && value !== null) {
        const stringValue = String(value);
        const existingValue = aggregatedData[key];

        if (!existingValue) {
          aggregatedData[key] = { [stringValue]: occurrences };
        } else if (existingValue && typeof existingValue === "object" && existingValue.constructor === Object) {
          const countObject = existingValue as Record<string, number>;
          countObject[stringValue] = (countObject[stringValue] || 0) + occurrences;
        } else {
          const oldValue = String(existingValue);
          aggregatedData[key] = {
            [oldValue]: 1,
            [stringValue]: occurrences
          };
        }
      }
    }
  };

  // Length-prefix each part so two values can't run together and merge groups.
  const groupKeyPart = (value: unknown) => {
    if (value === undefined || value === null) return "-";
    const text = String(value);
    return `${text.length}:${text}`;
  };

  const foldEventIntoGroups = (
    groups: Map<string, TAggregationGroup>,
    eventType: string,
    event: SingleEventData,
    occurrences: number,
    breakdownDimensions: string[]
  ) => {
    const properties = event.properties as Record<string, unknown> | undefined | null;

    let groupKey = groupKeyPart(event.distinctId) + groupKeyPart(event.organizationId);
    for (const dim of breakdownDimensions) {
      groupKey += groupKeyPart(properties?.[dim]);
    }

    let group = groups.get(groupKey);
    if (!group) {
      const breakdownValues: Record<string, string> = {};
      for (const dim of breakdownDimensions) {
        const value = properties?.[dim];
        if (value !== undefined && value !== null) breakdownValues[dim] = String(value);
      }
      group = {
        distinctId: event.distinctId,
        organizationId: event.organizationId,
        organizationName: event.organizationName,
        breakdownValues,
        properties: { count: 0 }
      };
      groups.set(groupKey, group);
    }

    group.properties.count += occurrences;
    foldEventProperties(group.properties, properties, occurrences, breakdownDimensions);

    if (eventType === PostHogEventTypes.SecretPulled && properties) {
      const { channel, numberOfSecrets } = properties as TSecretModifiedEvent["properties"];
      const channelKey = channel ?? "unknown";
      group.numberOfSecretsByChannel ??= {};
      group.numberOfSecretsByChannel[channelKey] =
        (group.numberOfSecretsByChannel[channelKey] ?? 0) + numberOfSecrets * occurrences;
    }
  };

  // Most events repeat an earlier one byte for byte (same actor, same path), so count identical payloads and parse
  // each distinct one once. Only the aggregates are kept, never the events.
  const foldShardEvents = async (streamKey: string, eventType: string, bucketId: string, endId: string | null) => {
    const groups = new Map<string, TAggregationGroup>();
    const breakdownDimensions = AGGREGATION_BREAKDOWN_DIMENSIONS[eventType as PostHogEventTypes] || [];
    const payloadOccurrences = new Map<string, number>();

    let lastId: string | null = null;
    let collected = 0;
    let folded = 0;

    const foldCountedPayloads = async () => {
      let foldedSinceYield = 0;
      for (const [payload, occurrences] of payloadOccurrences) {
        try {
          foldEventIntoGroups(
            groups,
            eventType,
            JSON.parse(payload) as SingleEventData,
            occurrences,
            breakdownDimensions
          );
          folded += occurrences;
        } catch (error) {
          logger.error(error, `Skipping unparseable telemetry event [event=${eventType} bucket=${bucketId}]`);
        }

        foldedSinceYield += 1;
        if (foldedSinceYield >= TELEMETRY_YIELD_EVERY) {
          foldedSinceYield = 0;
          // eslint-disable-next-line no-await-in-loop
          await yieldToEventLoop();
        }
      }
      payloadOccurrences.clear();
    };

    while (collected < TELEMETRY_EVENT_STREAM_COLLECT_CEILING) {
      const pageSize = Math.min(TELEMETRY_EVENT_STREAM_PAGE_SIZE, TELEMETRY_EVENT_STREAM_COLLECT_CEILING - collected);
      // eslint-disable-next-line no-await-in-loop
      const page = await keyStore.streamRange(streamKey, lastId ? `(${lastId}` : "-", endId ?? "+", pageSize);
      if (page.length === 0) break;

      for (const [, fields] of page) {
        const payload = fields[1];
        if (payload) payloadOccurrences.set(payload, (payloadOccurrences.get(payload) ?? 0) + 1);
      }

      collected += page.length;
      // eslint-disable-next-line prefer-destructuring
      lastId = page[page.length - 1][0];

      if (payloadOccurrences.size >= TELEMETRY_DISTINCT_PAYLOADS_HELD) {
        // eslint-disable-next-line no-await-in-loop
        await foldCountedPayloads();
      }
      if (page.length < pageSize) break;
    }

    await foldCountedPayloads();

    if (collected >= TELEMETRY_EVENT_STREAM_COLLECT_CEILING) {
      logger.warn(
        `Product analytics aggregation hit the collection ceiling for bucket ${bucketId} of ${eventType} [collected=${collected}] [ceiling=${TELEMETRY_EVENT_STREAM_COLLECT_CEILING}] [maxLen=${TELEMETRY_EVENT_STREAM_MAX_ENTRIES}]: the shard is backing up; the run keeps draining it while it has time, and what is left is dropped once it ages past the retention window or the stream hits its MAXLEN cap`
      );
    }

    recordProductAnalyticsDroppedMetric({
      eventType,
      reason: ProductAnalyticsDropReason.Unparseable,
      count: collected - folded
    });

    return { groups, collected, folded, lastId };
  };

  const publishAggregatedEvents = async (
    client: PostHog,
    eventType: string,
    groups: Map<string, TAggregationGroup>,
    range: { streamKey: string; endId: string },
    orgsIdentifyAttempted: Set<string>
  ) => {
    if (groups.size === 0) return;

    const instanceId = await getInstanceId();
    const timestamp = new Date(Number(range.endId.split("-")[0]));
    let publishedSinceYield = 0;

    for (const [groupKey, group] of groups) {
      const { distinctId, organizationId, properties } = group;

      if (organizationId && !orgsIdentifyAttempted.has(organizationId)) {
        orgsIdentifyAttempted.add(organizationId);
        try {
          const groupIdentifyCacheKey = KeyStorePrefixes.TelemetryGroupIdentify(organizationId);
          // eslint-disable-next-line no-await-in-loop
          const wasSet = await keyStore.setItemWithExpiryNX(
            groupIdentifyCacheKey,
            KeyStoreTtls.TelemetryGroupIdentifyInSeconds,
            "1"
          );
          if (wasSet) {
            // eslint-disable-next-line no-await-in-loop
            const groupProperties = await getOrgGroupProperties(organizationId, group.organizationName);
            client.groupIdentify({
              groupType: "organization",
              groupKey: organizationId,
              properties: groupProperties,
              distinctId
            });
          }
        } catch (error) {
          logger.error(error, "Failed to identify PostHog organization");
        }
      }

      if (group.numberOfSecretsByChannel) {
        properties.numberOfSecretsByChannel = group.numberOfSecretsByChannel;
      }

      Object.assign(properties, group.breakdownValues);

      if (organizationId) {
        properties.orgId = organizationId;
      }

      if (instanceId) {
        properties.instanceId = instanceId;
      }

      const propertiesBytes = Buffer.byteLength(JSON.stringify(properties));
      if (propertiesBytes >= TELEMETRY_POSTHOG_EVENT_SIZE_WARN_BYTES) {
        logger.warn(
          `Product analytics aggregated event for ${eventType} is ${propertiesBytes} bytes [distinctId=${distinctId}] [events=${properties.count}]: PostHog discards events over 1 MB without reporting an error`
        );
      }

      client.capture({
        event: `${eventType} aggregated`,
        distinctId,
        properties,
        uuid: uuidv5(`${range.streamKey}|${range.endId}|${groupKey}`, TELEMETRY_AGGREGATED_EVENT_ID_NAMESPACE),
        timestamp,
        ...(organizationId ? { groups: { organization: organizationId } } : {})
      });

      publishedSinceYield += 1;
      if (publishedSinceYield >= TELEMETRY_YIELD_EVERY) {
        publishedSinceYield = 0;
        // eslint-disable-next-line no-await-in-loop
        await yieldToEventLoop();
      }
    }
  };

  const recordShardBacklog = async (streamKey: string, eventType: string, bucketId: string) => {
    // The XLEN is bought solely for this metric, so it is not worth a round trip per drained shard
    // on the instances (the default) that export nothing.
    if (!isOtelMetricsEnabled()) return;

    try {
      recordProductAnalyticsBacklogMetric({ eventType, backlog: await keyStore.streamLength(streamKey) });
    } catch (error) {
      logger.error(error, `Failed to measure backlog on bucket ${bucketId} for ${eventType}`);
    }
  };

  const flushBeforeRunEnds = async (client: PostHog, run: TAggregationRun) => {
    const flushBy = run.deadlineAt + TELEMETRY_FLUSH_GRACE_MS;
    if (!Number.isFinite(flushBy)) {
      await client.flush();
      return;
    }

    const flushed = client.flush();
    // The SDK keeps sending after we stop waiting. The range's events carry the same ids when it is replayed.
    flushed.catch(() => {});

    let timer: NodeJS.Timeout | undefined;
    const ranOutOfTime = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new RangeNotDeliveredError("timed-out", "PostHog did not confirm the upload before the run had to stop")
          ),
        Math.max(flushBy - Date.now(), 0)
      );
    });

    try {
      await Promise.race([flushed, ranOutOfTime]);
    } finally {
      clearTimeout(timer);
    }
  };

  // The range's last id is saved before publishing and cleared after the trim, so if a run dies in between, the next
  // one re-sends exactly that range under the same ids.
  const drainShardRange = async (eventType: string, bucketId: string, run: TAggregationRun) => {
    if (!postHog) return { published: 0, hasMore: false, delivered: false };

    const streamKey = KeyStorePrefixes.TelemetryAggregatedEventStream(eventType, bucketId);
    const publishingKey = KeyStorePrefixes.TelemetryAggregatedEventStreamPublishing(eventType, bucketId);
    const attemptsKey = KeyStorePrefixes.TelemetryAggregatedEventStreamPublishAttempts(eventType, bucketId);

    const interruptedEndId = await keyStore.getItemPrimary(publishingKey);
    const { groups, collected, folded, lastId } = await foldShardEvents(
      streamKey,
      eventType,
      bucketId,
      interruptedEndId
    );

    if (collected === 0 || !lastId) {
      if (interruptedEndId) {
        await keyStore.deleteItemIfValue(publishingKey, interruptedEndId);
        await keyStore.deleteItem(attemptsKey);
        return { published: 0, hasMore: true, delivered: false };
      }
      recordProductAnalyticsBacklogMetric({ eventType, backlog: 0 });
      return { published: 0, hasMore: false, delivered: false };
    }

    const endId = interruptedEndId ?? lastId;
    if (!interruptedEndId) {
      await keyStore.setItemWithExpiry(publishingKey, TELEMETRY_EVENT_STREAM_KEY_TTL_SECONDS, endId);
    }

    const client = createRangeClient();
    let refusal: unknown;
    let everyRefusalPermanent = true;
    const noteRefusal = (error: unknown) => {
      refusal ??= error;
      if (!isPermanentRefusal(error)) everyRefusalPermanent = false;
    };
    // The SDK also sends by itself once a batch is queued, and drops a batch PostHog refuses there with only a log.
    // The awaited flush() then finds nothing left and resolves, so the error event is the only signal.
    const stopListening = client.on("error", noteRefusal);
    try {
      await publishAggregatedEvents(client, eventType, groups, { streamKey, endId }, run.orgsIdentifyAttempted);
      await settleCapturedEvents();
      try {
        await flushBeforeRunEnds(client, run);
      } catch (error) {
        if (error instanceof RangeNotDeliveredError && !refusal) throw error;
        noteRefusal(error);
      }
    } finally {
      stopListening();
    }
    if (refusal) {
      throw new RangeNotDeliveredError(
        "refused",
        `PostHog did not accept a batch from this range: ${refusal instanceof Error ? refusal.message : String(refusal)}`,
        { endId, collected, permanent: everyRefusalPermanent }
      );
    }

    await keyStore.streamTrim(streamKey, endId, true);
    // Only if it is still ours: a run that outlived its window may find a later run's range recorded here.
    await keyStore.deleteItemIfValue(publishingKey, endId);
    if (interruptedEndId) await keyStore.deleteItem(attemptsKey);

    recordProductAnalyticsPublishedMetric({ eventType, count: folded });
    await recordShardBacklog(streamKey, eventType, bucketId);

    logger.info(`Processed ${folded} events from bucket ${bucketId} for ${eventType}`);
    return {
      published: folded,
      hasMore: Boolean(interruptedEndId) || collected >= TELEMETRY_EVENT_STREAM_COLLECT_CEILING,
      delivered: true
    };
  };

  const processBucketEvents = async (eventType: string, bucketId: string, run: TAggregationRun) => {
    if (!postHog) return { published: 0, expired: 0 };

    const streamKey = KeyStorePrefixes.TelemetryAggregatedEventStream(eventType, bucketId);

    try {
      await keyStore.setExpiry(streamKey, TELEMETRY_EVENT_STREAM_KEY_TTL_SECONDS);
    } catch (error) {
      logger.error(error, `Failed to refresh key expiry on bucket ${bucketId} for ${eventType}`);
    }

    let expired = 0;
    try {
      expired = await keyStore.streamTrim(streamKey, `${Date.now() - TELEMETRY_EVENT_STREAM_RETENTION_MS}-0`);
      recordProductAnalyticsDroppedMetric({
        eventType,
        reason: ProductAnalyticsDropReason.Retention,
        count: expired
      });
    } catch (error) {
      logger.error(error, `Failed to apply retention trim to bucket ${bucketId} for ${eventType}`);
    }

    let published = 0;
    let stoppedEarly = false;
    try {
      let hasMore = true;
      while (hasMore) {
        if (run.halted || Date.now() >= run.deadlineAt) {
          // eslint-disable-next-line no-param-reassign
          run.shardsLeftUndrained += 1;
          stoppedEarly = true;
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        const range = await drainShardRange(eventType, bucketId, run);
        published += range.published;
        hasMore = range.hasMore;
        if (range.delivered) {
          /* eslint-disable no-param-reassign */
          run.deliveredRanges += 1;
          run.refusalsSinceDelivery = 0;
          /* eslint-enable no-param-reassign */
        }
      }
    } catch (error) {
      stoppedEarly = true;
      /* eslint-disable no-param-reassign */
      if (error instanceof RangeNotDeliveredError && error.reason === "refused") {
        run.refusedRanges.push({
          eventType,
          bucketId,
          endId: error.range?.endId ?? "",
          collected: error.range?.collected ?? 0,
          permanent: error.range?.permanent ?? false
        });
        run.refusalsSinceDelivery += 1;
        if (!run.halted && run.refusalsSinceDelivery >= TELEMETRY_REFUSALS_BEFORE_HALT) {
          run.halted = true;
          logger.warn(
            `Product analytics aggregation stopped starting new shards after PostHog refused ${run.refusalsSinceDelivery} in a row with none accepted in between`
          );
        }
      } else if (error instanceof RangeNotDeliveredError) {
        run.timedOutRanges += 1;
      }
      /* eslint-enable no-param-reassign */
      logger.error(error, `Failed to process bucket ${bucketId} for ${eventType}`);
    }

    // A shard can only have been full if it hit the ceiling or was not drained, so only those pay for the XLEN.
    let held = published;
    if (
      held < TELEMETRY_EVENT_STREAM_MAX_ENTRIES &&
      (stoppedEarly || published >= TELEMETRY_EVENT_STREAM_COLLECT_CEILING)
    ) {
      try {
        held += await keyStore.streamLength(streamKey);
      } catch (error) {
        logger.error(error, `Failed to measure bucket ${bucketId} for ${eventType}`);
      }
    }
    if (held >= TELEMETRY_EVENT_STREAM_MAX_ENTRIES) {
      logger.warn(
        `Product analytics shard ${bucketId} of ${eventType} held ${held} events, at its ${TELEMETRY_EVENT_STREAM_MAX_ENTRIES} entry cap: older events were likely dropped before they could be published`
      );
    }

    return { published, expired };
  };

  const drainAllShards = async (run: TAggregationRun) => {
    for (const eventType of POSTHOG_AGGREGATED_EVENTS) {
      let totalProcessed = 0;
      let totalExpired = 0;
      logger.info(`Starting bucket processing for ${eventType}`);

      for (let i = 0; i < TELEMETRY_BUCKET_NAMES.length; i += BUCKET_CONCURRENCY) {
        const batch = TELEMETRY_BUCKET_NAMES.slice(i, i + BUCKET_CONCURRENCY);
        // eslint-disable-next-line no-await-in-loop
        const results = await Promise.all(batch.map((bucketId) => processBucketEvents(eventType, bucketId, run)));
        totalProcessed += results.reduce((sum, result) => sum + result.published, 0);
        totalExpired += results.reduce((sum, result) => sum + result.expired, 0);
      }

      logger.info(`Completed processing ${totalProcessed} total events for ${eventType}`);

      if (totalExpired > 0) {
        logger.warn(
          `Product analytics aggregation dropped ${totalExpired} events for ${eventType} that aged past the ${
            TELEMETRY_EVENT_STREAM_RETENTION_MS / 60_000
          }-minute retention window before they could be published`
        );
      }
    }
  };

  // Only a permanent refusal in a run that delivered other ranges counts, which shows PostHog was up and this range is
  // what it rejects. The range is dropped in the run whose own attempt reached the limit, never without trying it.
  const recordRefusedRuns = async (refusedRanges: TRefusedRange[]) => {
    for (const { eventType, bucketId, endId, collected, permanent } of refusedRanges) {
      // eslint-disable-next-line no-continue
      if (!permanent || !endId) continue;
      const streamKey = KeyStorePrefixes.TelemetryAggregatedEventStream(eventType, bucketId);
      const publishingKey = KeyStorePrefixes.TelemetryAggregatedEventStreamPublishing(eventType, bucketId);
      const attemptsKey = KeyStorePrefixes.TelemetryAggregatedEventStreamPublishAttempts(eventType, bucketId);
      try {
        // eslint-disable-next-line no-await-in-loop
        const refusedRuns = await keyStore.incrementBy(attemptsKey, 1);
        // eslint-disable-next-line no-await-in-loop
        await keyStore.setExpiry(attemptsKey, TELEMETRY_EVENT_STREAM_KEY_TTL_SECONDS);
        // eslint-disable-next-line no-continue
        if (refusedRuns < TELEMETRY_RANGE_MAX_REFUSED_RUNS) continue;

        // eslint-disable-next-line no-await-in-loop
        await keyStore.streamTrim(streamKey, endId, true);
        // eslint-disable-next-line no-await-in-loop
        await keyStore.deleteItemIfValue(publishingKey, endId);
        // eslint-disable-next-line no-await-in-loop
        await keyStore.deleteItem(attemptsKey);
        recordProductAnalyticsDroppedMetric({
          eventType,
          reason: ProductAnalyticsDropReason.Rejected,
          count: collected
        });
        logger.error(
          `Product analytics aggregation dropped ${collected} events from bucket ${bucketId} for ${eventType} [rangeEnd=${endId}] [refusedRuns=${refusedRuns}]: PostHog rejected them as invalid in every run that published other shards, so they were removed to let the shard drain`
        );
      } catch (error) {
        logger.error(error, `Failed to count a refused range on bucket ${bucketId} for ${eventType}`);
      }
    }
  };

  // Rejects when a range was not delivered, so the cron retries. A refused range stops only its own shard; the run
  // stops starting new ranges only once refusals pile up with nothing accepted. Shards still get their age trim and
  // expiry refresh after draining stops.
  const processAggregatedEvents = async ({ deadlineAt = Number.POSITIVE_INFINITY }: { deadlineAt?: number } = {}) => {
    if (!postHog) return;

    const run: TAggregationRun = {
      orgsIdentifyAttempted: new Set<string>(),
      deadlineAt,
      refusedRanges: [],
      timedOutRanges: 0,
      deliveredRanges: 0,
      refusalsSinceDelivery: 0,
      halted: false,
      shardsLeftUndrained: 0
    };

    await drainAllShards(run);

    if (run.refusedRanges.length > 0 && run.deliveredRanges > 0) {
      await recordRefusedRuns(run.refusedRanges);
    }

    if (run.refusedRanges.length > 0 || run.timedOutRanges > 0) {
      const cause = run.halted
        ? "PostHog refused several batches in a row, so the run stopped early"
        : "PostHog did not accept or confirm some batches";
      throw new Error(
        `Product analytics aggregation could not publish every shard: ${cause} [refused=${run.refusedRanges.length}] [timedOut=${run.timedOutRanges}] [delivered=${run.deliveredRanges}] [shardsLeftUndrained=${run.shardsLeftUndrained}]. The events stay buffered and are published by a later run, unless they first age past the retention window`
      );
    }

    if (run.shardsLeftUndrained > 0) {
      logger.warn(
        `Product analytics aggregation ran out of time and left ${run.shardsLeftUndrained} shards for the next run`
      );
    }
  };

  // Shorter TTL for in-memory fallback to bound memory growth during Redis outages
  const IN_MEMORY_IDENTIFY_FALLBACK_TTL_MS = 5 * 60 * 1000; // 5 minutes

  // In-memory fallback dedup set to limit blast radius during Redis outages
  const inMemoryIdentifyDedup = new Set<string>();

  const identifyUser = async (
    distinctId: string,
    properties: {
      email?: string;
      username?: string;
      userId?: string;
      firstName?: string;
      lastName?: string;
      isMfaEnabled?: boolean;
      isEmailVerified?: boolean;
      superAdmin?: boolean;
    },
    { skipDedup }: { skipDedup?: boolean } = {}
  ) => {
    if (postHog && distinctId) {
      if (!skipDedup) {
        try {
          const cacheKey = KeyStorePrefixes.TelemetryIdentify(distinctId);
          // Atomic SET NX + EX: only the first caller within the TTL window proceeds
          const wasSet = await keyStore.setItemWithExpiryNX(
            cacheKey,
            KeyStoreTtls.TelemetryIdentifyIdentityInSeconds,
            "1"
          );
          if (!wasSet) return;
        } catch (error) {
          logger.error(error, `Failed to check PostHog identify dedup cache for distinctId=${distinctId}`);
          // In-memory fallback to limit blast radius during Redis outage
          if (inMemoryIdentifyDedup.has(distinctId)) return;
          inMemoryIdentifyDedup.add(distinctId);
          const timer = setTimeout(() => inMemoryIdentifyDedup.delete(distinctId), IN_MEMORY_IDENTIFY_FALLBACK_TTL_MS);
          timer.unref();
        }
      }
      try {
        postHog.identify({ distinctId, properties });
      } catch (err) {
        logger.error(err, `Failed to call postHog.identify for distinctId=${distinctId}`);
      }
    }
  };

  // In-memory fallback dedup set to limit blast radius during Redis outages
  const inMemoryIdentityDedup = new Set<string>();

  const identifyIdentity = async (
    identityId: string,
    properties: {
      name?: string;
      authMethod?: string;
    }
  ) => {
    if (postHog && identityId) {
      const dedupKey = `${identityId}-${properties.authMethod ?? ""}`;
      try {
        const cacheKey = KeyStorePrefixes.TelemetryIdentifyIdentity(dedupKey);
        // Atomic SET NX + EX: only the first caller within the TTL window proceeds
        const wasSet = await keyStore.setItemWithExpiryNX(
          cacheKey,
          KeyStoreTtls.TelemetryIdentifyIdentityInSeconds,
          "1"
        );
        if (!wasSet) return;
      } catch (error) {
        logger.error(error, `Failed to check PostHog identity dedup cache [identityId=${identityId}]`);
        // In-memory fallback to limit blast radius during Redis outage
        if (inMemoryIdentityDedup.has(dedupKey)) return;
        inMemoryIdentityDedup.add(dedupKey);
        const timer = setTimeout(() => inMemoryIdentityDedup.delete(dedupKey), IN_MEMORY_IDENTIFY_FALLBACK_TTL_MS);
        timer.unref();
        // falls through intentionally: first caller during Redis outage still identifies
      }

      const distinctId = `identity-${identityId}`;
      const enrichedProperties = {
        ...properties,
        actorType: ActorType.IDENTITY,
        ...(properties.name ? { name: `[Machine Identity] ${properties.name}` } : {})
      };
      try {
        postHog.identify({ distinctId, properties: enrichedProperties });
      } catch (err) {
        logger.error(err, `Failed to call postHog.identify for machine identity [identityId=${identityId}]`);
      }
    }
  };

  const setOrgGroupProperties = async (orgs: { organizationId: string; properties: Record<string, unknown> }[]) => {
    if (!postHog) return;

    for (let i = 0; i < orgs.length; i += ORG_GROUP_PROPERTIES_BATCH_SIZE) {
      orgs.slice(i, i + ORG_GROUP_PROPERTIES_BATCH_SIZE).forEach(({ organizationId, properties }) => {
        postHog.groupIdentify({ groupType: "organization", groupKey: organizationId, properties });
      });

      // See settleCapturedEvents: without the yield, flush() finds an empty queue and sends nothing.
      // eslint-disable-next-line no-await-in-loop
      await settleCapturedEvents();
      // eslint-disable-next-line no-await-in-loop
      await postHog.flush();
    }
  };

  const flushAll = async () => {
    if (postHog) {
      await postHog.shutdown();
    }
  };

  return {
    sendLoopsEvent,
    sendHubSpotSignupEvent,
    isHubSpotSignupAttributionEnabled,
    sendHubSpotSignupAttribution,
    sendPostHogEvents,
    identifyUser,
    identifyIdentity,
    processAggregatedEvents,
    setOrgGroupProperties,
    flushAll,
    getBucketForDistinctId
  };
};

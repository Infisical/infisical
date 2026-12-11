import { requestContext } from "@fastify/request-context";
import { isAxiosError } from "axios";
import { PostHog } from "posthog-node";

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

const TELEMETRY_EVENT_STREAM_BATCH_SIZE = 10_000;
const TELEMETRY_EVENT_STREAM_COLLECT_CEILING = 50_000;
const TELEMETRY_EVENT_STREAM_MAX_ENTRIES = 100_000;
const TELEMETRY_EVENT_STREAM_RETENTION_MS = 30 * 60 * 1000;
const TELEMETRY_EVENT_STREAM_KEY_TTL_SECONDS = 60 * 60;
const BUCKET_CONCURRENCY = 2;

const ORG_GROUP_PROPERTIES_BATCH_SIZE = 1000;
const TELEMETRY_POSTHOG_MAX_QUEUE_SIZE = TELEMETRY_EVENT_STREAM_COLLECT_CEILING * BUCKET_CONCURRENCY;

type AggregatedEventData = Record<string, unknown>;
type SingleEventData = {
  distinctId: string;
  event: string;
  properties: unknown;
  organizationId: string;
  organizationName?: string;
};

export type TTelemetryServiceFactory = ReturnType<typeof telemetryServiceFactory>;
export type TTelemetryServiceFactoryDep = {
  instanceConfigService: TInstanceConfigService;
  keyStore: Pick<
    TKeyStoreFactory,
    "incrementBy" | "setItemWithExpiryNX" | "setExpiry" | "streamAdd" | "streamCollect" | "streamTrim" | "streamLength"
  >;
  licenseService: TLicenseService;
  orgDAL: Pick<TOrgDALFactory, "findOrgById">;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "find">;
};

const settleCapturedEvents = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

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
    ? new PostHog(appCfg.POSTHOG_PROJECT_API_KEY, {
        host: appCfg.POSTHOG_HOST,
        maxQueueSize: TELEMETRY_POSTHOG_MAX_QUEUE_SIZE
      })
    : undefined;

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
    ipAddress
  }: {
    email: string;
    signupMethod: HubSpotSignupMethod;
    firstName?: string;
    lastName?: string;
    hubspotUtk?: string;
    firstTouch?: TSignupFirstTouch;
    signupPageUri?: string;
    ipAddress?: string;
  }) => {
    if (isHubSpotSignupTrackingEnabled()) {
      try {
        const siteUrl = appCfg.SITE_URL || "https://app.infisical.com";
        const withAttribution = isHubSpotSignupAttributionEnabled();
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
        if (hubspotUtk) {
          context.hutk = hubspotUtk;
        }

        if (withAttribution && ipAddress) {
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
    ipAddress
  }: {
    userId: string;
    email: string;
    userCreatedAt: Date;
    attributionSource: string;
    attributionType: SignupAttributionType;
    ipAddress?: string;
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
      if (ipAddress) context.ipAddress = ipAddress;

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

  const aggregateGroupProperties = (events: SingleEventData[], excludeKeys: string[] = []): AggregatedEventData => {
    const aggregatedData: AggregatedEventData = {};

    // Set the total count
    aggregatedData.count = events.length;

    events.forEach((event) => {
      if (!event.properties) return;

      Object.entries(event.properties as Record<string, unknown>).forEach(([key, value]: [string, unknown]) => {
        // Skip properties that are used as breakdown dimensions (they're set as flat values on the event)
        if (excludeKeys.includes(key)) return;
        if (Array.isArray(value)) {
          // For arrays, count occurrences of each item
          const existingCounts =
            aggregatedData[key] &&
            typeof aggregatedData[key] === "object" &&
            aggregatedData[key]?.constructor === Object
              ? (aggregatedData[key] as Record<string, number>)
              : {};

          value.forEach((item) => {
            const itemKey = typeof item === "object" ? JSON.stringify(item) : String(item);
            existingCounts[itemKey] = (existingCounts[itemKey] || 0) + 1;
          });

          aggregatedData[key] = existingCounts;
        } else if (typeof value === "object" && value?.constructor === Object) {
          // For objects, count occurrences of each field value
          const existingCounts =
            aggregatedData[key] &&
            typeof aggregatedData[key] === "object" &&
            aggregatedData[key]?.constructor === Object
              ? (aggregatedData[key] as Record<string, number>)
              : {};

          if (value) {
            Object.values(value).forEach((fieldValue) => {
              const valueKey = typeof fieldValue === "object" ? JSON.stringify(fieldValue) : String(fieldValue);
              existingCounts[valueKey] = (existingCounts[valueKey] || 0) + 1;
            });
          }
          aggregatedData[key] = existingCounts;
        } else if (typeof value === "number") {
          // For numbers, add to existing sum
          aggregatedData[key] = ((aggregatedData[key] as number) || 0) + value;
        } else if (value !== undefined && value !== null) {
          // For other types (strings, booleans, etc.), count occurrences
          const stringValue = String(value);
          const existingValue = aggregatedData[key];

          if (!existingValue) {
            aggregatedData[key] = { [stringValue]: 1 };
          } else if (existingValue && typeof existingValue === "object" && existingValue.constructor === Object) {
            const countObject = existingValue as Record<string, number>;
            countObject[stringValue] = (countObject[stringValue] || 0) + 1;
          } else {
            const oldValue = String(existingValue);
            aggregatedData[key] = {
              [oldValue]: 1,
              [stringValue]: 1
            };
          }
        }
      });
    });

    return aggregatedData;
  };

  const parseEventPayloads = (entries: [string, string[]][], context: string): SingleEventData[] => {
    const parsed: SingleEventData[] = [];
    for (const [, fields] of entries) {
      const payload = fields[1];
      if (payload) {
        try {
          parsed.push(JSON.parse(payload) as SingleEventData);
        } catch (error) {
          logger.error(error, `Skipping unparseable telemetry event [${context}]`);
        }
      }
    }
    return parsed;
  };

  const publishAggregatedEvents = async (
    eventType: string,
    events: SingleEventData[],
    orgsIdentifyAttempted: Set<string>
  ) => {
    if (!postHog || events.length === 0) return;

    const eventsGrouped = new Map<string, SingleEventData[]>();

    const breakdownDimensions = AGGREGATION_BREAKDOWN_DIMENSIONS[eventType as PostHogEventTypes] || [];

    events.forEach((event) => {
      const breakdownValues: Record<string, string> = {};
      if (breakdownDimensions.length > 0 && event.properties) {
        const props = event.properties as Record<string, unknown>;
        for (const dim of breakdownDimensions) {
          if (props[dim] !== undefined && props[dim] !== null) {
            breakdownValues[dim] = String(props[dim]);
          }
        }
      }
      const key = JSON.stringify({ id: event.distinctId, org: event.organizationId, ...breakdownValues });
      if (!eventsGrouped.has(key)) {
        eventsGrouped.set(key, []);
      }
      eventsGrouped.get(key)!.push(event);
    });

    const instanceId = await getInstanceId();

    for (const [eventsKey, groupedEvents] of eventsGrouped) {
      const key = JSON.parse(eventsKey) as { id: string; org?: string; [dim: string]: string | undefined };
      if (key.org && !orgsIdentifyAttempted.has(key.org)) {
        orgsIdentifyAttempted.add(key.org);
        try {
          const groupIdentifyCacheKey = KeyStorePrefixes.TelemetryGroupIdentify(key.org);
          // eslint-disable-next-line no-await-in-loop
          const wasSet = await keyStore.setItemWithExpiryNX(
            groupIdentifyCacheKey,
            KeyStoreTtls.TelemetryGroupIdentifyInSeconds,
            "1"
          );
          if (wasSet) {
            // eslint-disable-next-line no-await-in-loop
            const groupProperties = await getOrgGroupProperties(key.org, groupedEvents[0]?.organizationName);
            postHog.groupIdentify({
              groupType: "organization",
              groupKey: key.org,
              properties: groupProperties,
              distinctId: key.id
            });
          }
        } catch (error) {
          logger.error(error, "Failed to identify PostHog organization");
        }
      }
      const properties = aggregateGroupProperties(groupedEvents, breakdownDimensions);

      if (eventType === PostHogEventTypes.SecretPulled) {
        const numberOfSecretsByChannel: Record<string, number> = {};
        for (const event of groupedEvents) {
          const { channel, numberOfSecrets } = event.properties as TSecretModifiedEvent["properties"];
          const channelKey = channel ?? "unknown";
          numberOfSecretsByChannel[channelKey] = (numberOfSecretsByChannel[channelKey] ?? 0) + numberOfSecrets;
        }
        properties.numberOfSecretsByChannel = numberOfSecretsByChannel;
      }

      for (const dim of breakdownDimensions) {
        if (key[dim] !== undefined) {
          properties[dim] = key[dim];
        }
      }

      if (key.org) {
        properties.orgId = key.org;
      }

      if (instanceId) {
        properties.instanceId = instanceId;
      }

      postHog.capture({
        event: `${eventType} aggregated`,
        distinctId: key.id,
        properties,
        ...(key.org ? { groups: { organization: key.org } } : {})
      });
    }
  };

  const collectShardEvents = async (streamKey: string, eventType: string, bucketId: string) => {
    const { entries, lastId } = await keyStore.streamCollect(
      streamKey,
      TELEMETRY_EVENT_STREAM_BATCH_SIZE,
      TELEMETRY_EVENT_STREAM_COLLECT_CEILING
    );

    if (entries.length >= TELEMETRY_EVENT_STREAM_COLLECT_CEILING) {
      logger.warn(
        `Product analytics aggregation hit the collection ceiling for bucket ${bucketId} of ${eventType} [collected=${entries.length}] [ceiling=${TELEMETRY_EVENT_STREAM_COLLECT_CEILING}] [maxLen=${TELEMETRY_EVENT_STREAM_MAX_ENTRIES}] — the shard is backing up; the excess is dropped once it ages past the retention window or the stream hits its MAXLEN cap`
      );
    }

    const events = parseEventPayloads(entries, `event=${eventType} bucket=${bucketId}`);

    recordProductAnalyticsDroppedMetric({
      eventType,
      reason: ProductAnalyticsDropReason.Unparseable,
      count: entries.length - events.length
    });

    return {
      events,
      collected: entries.length,
      lastId
    };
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

  const processBucketEvents = async (eventType: string, bucketId: string, orgsIdentifyAttempted: Set<string>) => {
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

    try {
      const { events, collected, lastId } = await collectShardEvents(streamKey, eventType, bucketId);

      if (collected === 0 || !lastId) {
        recordProductAnalyticsBacklogMetric({ eventType, backlog: 0 });
        return { published: 0, expired };
      }

      await publishAggregatedEvents(eventType, events, orgsIdentifyAttempted);

      await settleCapturedEvents();

      await postHog.flush();

      await keyStore.streamTrim(streamKey, lastId, true);

      recordProductAnalyticsPublishedMetric({ eventType, count: events.length });
      await recordShardBacklog(streamKey, eventType, bucketId);

      logger.info(`Processed ${events.length} events from bucket ${bucketId} for ${eventType}`);
      return { published: events.length, expired };
    } catch (error) {
      logger.error(error, `Failed to process bucket ${bucketId} for ${eventType}`);
      return { published: 0, expired };
    }
  };

  const processAggregatedEvents = async () => {
    if (!postHog) return;

    const orgsIdentifyAttempted = new Set<string>();

    for (const eventType of POSTHOG_AGGREGATED_EVENTS) {
      let totalProcessed = 0;
      let totalExpired = 0;
      logger.info(`Starting bucket processing for ${eventType}`);

      for (let i = 0; i < TELEMETRY_BUCKET_NAMES.length; i += BUCKET_CONCURRENCY) {
        const batch = TELEMETRY_BUCKET_NAMES.slice(i, i + BUCKET_CONCURRENCY);
        // eslint-disable-next-line no-await-in-loop
        const results = await Promise.all(
          batch.map((bucketId) => processBucketEvents(eventType, bucketId, orgsIdentifyAttempted))
        );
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

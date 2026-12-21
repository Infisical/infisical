import type { TPkiAlert } from "@app/hooks/api/pkiAlerts/types";
import {
  PkiAlertChannelTypeV2,
  PkiAlertEventTypeV2,
  PkiFilterFieldV2,
  PkiFilterOperatorV2,
  type TPkiAlertV2
} from "@app/hooks/api/pkiAlertsV2/types";
import { PkiItemType } from "@app/hooks/api/pkiCollections/constants";
import type { TPkiCollection } from "@app/hooks/api/pkiCollections/types";

import { createFixtureStore, fixtureMutation } from "../fixture-store";
import type { CertManagerLegacyAlertsAdapter, TLegacyCollectionItem } from "./contract-legacy";

const PROJECT_ID = "internal-pki";
const daysFromNow = (count: number) => new Date(Date.now() + count * 86_400_000).toISOString();
const ready = <T>(data: T) => ({ data, isPending: false, error: null });

const EDGE_COLLECTION_ID = "4b7e2c19-8d3a-4f6b-9c1e-5a2d7f0b3e84";
const ROOTS_COLLECTION_ID = "e1f3a5c7-9b2d-4e6f-8a0c-2d4f6b8a0c39";

const unscopedAlerts = createFixtureStore<TPkiAlertV2[]>([
  {
    id: "0f2d4b6a-8c1e-4a3f-b5d7-9e1a3c5f7b26",
    projectId: PROJECT_ID,
    applicationId: null,
    name: "wildcard-expiry-ops",
    description: "Warns the ops channel before any wildcard certificate expires.",
    eventType: PkiAlertEventTypeV2.EXPIRATION,
    alertBefore: "30d",
    filters: [
      {
        field: PkiFilterFieldV2.COMMON_NAME,
        operator: PkiFilterOperatorV2.STARTS_WITH,
        value: "*."
      }
    ],
    enabled: true,
    notificationConfig: { enableDailyNotification: false },
    channels: [
      {
        id: "7c9e1b3d-5f7a-4c2e-8b0d-1f3a5c7e9b40",
        channelType: PkiAlertChannelTypeV2.SLACK,
        config: { webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX" },
        enabled: true,
        createdAt: "2025-11-04T15:20:00Z",
        updatedAt: "2025-11-04T15:20:00Z"
      },
      {
        id: "2a4c6e8f-0b1d-4f3a-a5c7-e9b1d3f5a719",
        channelType: PkiAlertChannelTypeV2.EMAIL,
        config: { recipients: ["pki-oncall@example.com"] },
        enabled: true,
        createdAt: "2025-11-04T15:20:00Z",
        updatedAt: "2025-11-04T15:20:00Z"
      }
    ],
    lastRun: {
      timestamp: new Date(Date.now() - 6 * 3_600_000).toISOString(),
      status: "success",
      error: null
    },
    createdAt: "2025-11-04T15:20:00Z",
    updatedAt: "2025-11-04T15:20:00Z"
  },
  {
    id: "5d7f9b1c-3e5a-4c7e-9f1b-3d5f7a9c1e62",
    projectId: PROJECT_ID,
    applicationId: null,
    name: "revocation-webhook",
    eventType: PkiAlertEventTypeV2.REVOCATION,
    filters: [],
    enabled: false,
    notificationConfig: null,
    channels: [
      {
        id: "9e1b3d5f-7a9c-4e1f-b3d5-f7a9c1e3b584",
        channelType: PkiAlertChannelTypeV2.WEBHOOK,
        config: { url: "https://hooks.example.com/pki/revocations" },
        enabled: true,
        createdAt: "2025-08-19T10:05:00Z",
        updatedAt: "2025-08-19T10:05:00Z"
      }
    ],
    lastRun: {
      timestamp: new Date(Date.now() - 52 * 86_400_000).toISOString(),
      status: "failed",
      error: "The webhook endpoint returned 410 Gone."
    },
    createdAt: "2025-08-19T10:05:00Z",
    updatedAt: "2025-10-02T08:40:00Z"
  }
]);

const collections = createFixtureStore<TPkiCollection[]>([
  {
    id: EDGE_COLLECTION_ID,
    name: "edge-certificates",
    description: "Public certificates served by the edge load balancers.",
    projectId: PROJECT_ID,
    createdAt: "2024-09-12T11:00:00Z",
    updatedAt: "2024-09-12T11:00:00Z"
  },
  {
    id: ROOTS_COLLECTION_ID,
    name: "internal-roots",
    description: "",
    projectId: PROJECT_ID,
    createdAt: "2024-10-01T09:30:00Z",
    updatedAt: "2024-10-01T09:30:00Z"
  }
]);

const collectionAlerts = createFixtureStore<TPkiAlert[]>([
  {
    id: "8b0d2f4a-6c8e-4a1b-9d3f-5b7d9f1a3c57",
    name: "edge-expiry-30d",
    projectId: PROJECT_ID,
    pkiCollectionId: EDGE_COLLECTION_ID,
    alertBeforeDays: 30,
    recipientEmails: "netops@example.com,pki-oncall@example.com",
    createdAt: "2024-09-12T11:10:00Z",
    updatedAt: "2024-09-12T11:10:00Z"
  },
  {
    id: "3f5a7c9e-1b3d-4f5a-8c9e-1b3d5f7a9c28",
    name: "root-ca-expiry",
    projectId: PROJECT_ID,
    pkiCollectionId: ROOTS_COLLECTION_ID,
    alertBeforeDays: 365,
    recipientEmails: "security@example.com",
    createdAt: "2024-10-01T09:40:00Z",
    updatedAt: "2024-10-01T09:40:00Z"
  }
]);

const item = (
  id: string,
  collectionId: string,
  type: PkiItemType,
  friendlyName: string,
  notAfterDays: number
): TLegacyCollectionItem => ({
  id,
  collectionId,
  type,
  itemId: `${id}-item`,
  friendlyName,
  notBefore: daysFromNow(notAfterDays - 365),
  notAfter: daysFromNow(notAfterDays),
  createdAt: "2024-09-12T11:05:00Z",
  updatedAt: "2024-09-12T11:05:00Z"
});

const items = createFixtureStore<TLegacyCollectionItem[]>([
  item(
    "a1c3e5f7-9b2d-4f6a-8c0e-2b4d6f8a0c13",
    EDGE_COLLECTION_ID,
    PkiItemType.CERTIFICATE,
    "www.example.com",
    24
  ),
  item(
    "b2d4f6a8-0c3e-4a7b-9d1f-3c5e7a9b1d24",
    EDGE_COLLECTION_ID,
    PkiItemType.CERTIFICATE,
    "api.example.com",
    81
  ),
  item(
    "c3e5a7b9-1d4f-4b8c-a2e0-4d6f8b0c2e35",
    EDGE_COLLECTION_ID,
    PkiItemType.CERTIFICATE,
    "*.cdn.example.com",
    143
  ),
  item(
    "d4f6b8c0-2e5a-4c9d-b3f1-5e7a9c1d3f46",
    ROOTS_COLLECTION_ID,
    PkiItemType.CA,
    "Example Root CA G2",
    2190
  )
]);

export const legacyDemo: CertManagerLegacyAlertsAdapter = {
  useUnscopedLegacyAlerts: () => ready(unscopedAlerts.use()),
  useDeleteUnscopedLegacyAlert: fixtureMutation(({ alertId }) => {
    unscopedAlerts.update((entries) => entries.filter((entry) => entry.id !== alertId));
    return { id: alertId };
  }),
  useCollectionAlerts: () => ready(collectionAlerts.use()),
  useUpdateCollectionAlert: fixtureMutation(({ alertId, emails, ...patch }) => {
    let updated: TPkiAlert | undefined;
    collectionAlerts.update((entries) =>
      entries.map((entry) => {
        if (entry.id !== alertId) return entry;
        updated = {
          ...entry,
          ...patch,
          recipientEmails: emails ? emails.join(",") : entry.recipientEmails,
          updatedAt: new Date().toISOString()
        };
        return updated;
      })
    );
    if (!updated) throw new Error("Alert not found");
    return updated;
  }),
  useDeleteCollectionAlert: fixtureMutation(({ alertId }) => {
    collectionAlerts.update((entries) => entries.filter((entry) => entry.id !== alertId));
    return { id: alertId };
  }),
  useCollections: () => ready(collections.use()),
  useDeleteCollection: fixtureMutation(({ collectionId }) => {
    collections.update((entries) => entries.filter((entry) => entry.id !== collectionId));
    collectionAlerts.update((entries) =>
      entries.filter((entry) => entry.pkiCollectionId !== collectionId)
    );
    items.update((entries) => entries.filter((entry) => entry.collectionId !== collectionId));
    return { id: collectionId };
  }),
  useCollectionItems: ({ collectionId, offset, limit }) => {
    const matched = items.use().filter((entry) => entry.collectionId === collectionId);
    return ready({
      collectionItems: matched.slice(offset, offset + limit),
      totalCount: matched.length
    });
  },
  useRemoveCollectionItem: fixtureMutation(({ collectionId, itemId }) => {
    items.update((entries) =>
      entries.filter((entry) => entry.collectionId !== collectionId || entry.id !== itemId)
    );
    return { id: itemId };
  })
};

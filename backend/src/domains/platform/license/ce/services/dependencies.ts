import { InstanceEntitlements } from "../models/instance-entitlements";
import { Meter, TCountMeterKey } from "../models/meter";
import { Plan } from "../models/plan";
import { TEntitlementOrg, TOrgDeletedResult } from "./helpers/license-server-types";

// The instance's license: resolved once at boot, then replaced only by LicenseService.refreshInstanceEntitlements.
export type TInstanceEntitlementsCache = {
  get(): InstanceEntitlements;
  set(instanceEntitlements: InstanceEntitlements): void;
};

export type TPlanCache = {
  read(rootOrgId: string): Promise<{ plan: Plan | null; passThrough: boolean; stale: boolean }>;
  write(rootOrgId: string, plan: Plan): Promise<void>;
  markForRevalidation(rootOrgId: string, checkout: boolean): Promise<void>;
  delete(rootOrgId: string): Promise<void>;
  acquireRevalidateLock(rootOrgId: string): Promise<string | null>;
};

export type TUsageReportCache = {
  acquireReconcileMarker(orgId: string): Promise<boolean>;
  isReconciled(orgId: string): Promise<boolean>;
  lastReported(reportOrgId: string, meterKey: string): Promise<number | null>;
  recordReported(reportOrgId: string, meterKey: string, value: number): Promise<void>;
};

// Where a counted unit lives. projectId is null for units held at the org.
export type TUsageAttribution = { orgId: string; projectId: string | null; count: number };

// What a count is made of: rows add up to total minus users (users are counted but not attributed).
export type TUsageBreakdown = { total: number; users: number; rows: TUsageAttribution[] };

// A counter states which meter it counts in its type, so a counter handed in under another meter's key does not compile.
export type TUsageCounter<K extends TCountMeterKey = TCountMeterKey> = {
  readonly meter: Meter<K, "count">;
  // A null orgId counts the whole instance: a self-hosted license covers every org in the database.
  count(orgId: string | null): Promise<number>;
  // Same scope and the same query rules as count (one shared query, or queries built on the same filter), so the
  // billed figure and its explanation agree. Reads that run apart can differ by a change made between them.
  breakdown(orgId: string | null): Promise<TUsageBreakdown>;
};

// Seats are License's own billing rule (SeatUsage), counted from the org directory, so no domain hands them in.
type TSeatMeterKey = typeof Meter.Identities.key | typeof Meter.UserIdentities.key;

export type TProductCountMeterKey = Exclude<TCountMeterKey, TSeatMeterKey>;

// One counter per product count meter. Every key is required, so a count meter added to the catalog without a
// counter does not compile where domains.ts registers them.
export type TProductUsageCounters = { [K in TProductCountMeterKey]: TUsageCounter<K> };

// The org facts License needs, handed in by Organizations after it is built (LicenseModule.register), so License
// depends on no other domain.
export type TLicenseOrgDirectory = {
  // Null when the org doesn't exist.
  findRootOrgId(orgId: string): Promise<string | null>;
  // Falls back to the org itself when it doesn't exist.
  resolveRootOrgId(orgId: string): Promise<string>;
  // Null orgId counts the whole instance.
  countBillableOrgActors(orgId: string | null): Promise<{ users: number; identities: number }>;
  // Where the billable identities live, for the identities meter's breakdown. Null orgId covers the instance.
  getBillableIdentityOwnershipBreakdown(orgId: string | null): Promise<TUsageAttribution[]>;
};

// Everything License needs from the domains built after it, handed in with one LicenseModule.register call.
export type TLicenseDependents = {
  orgDirectory: TLicenseOrgDirectory;
  usageCounters: TProductUsageCounters;
};

// What the services read the counters through once they are registered.
export type TUsageCounterRegistry = {
  get(meter: Meter): TUsageCounter | undefined;
  all(): TUsageCounter[];
};

// All licensing decisions go through EE. No CE fallback on purpose, so the free tier stays EE-licensed.
export type TLicensePolicyService = {
  // What this instance is licensed for: Cloud, an online or offline license key, or the community edition.
  resolveInstanceEntitlements(): Promise<InstanceEntitlements>;
  // Null when there's no online license; throws when the License Server fails.
  refreshInstanceEntitlements(): Promise<InstanceEntitlements | null>;
  // Whether refreshInstanceEntitlements should run on a timer.
  hasOnlineLicense(): boolean;
  // Whether LICENSE_KEY or LICENSE_KEY_OFFLINE holds an offline key, whether or not it verifies.
  isOffline(): boolean;
  // Cloud only: a root org's plan. Throws when the License Server can't be read.
  fetchPlan(rootOrg: TEntitlementOrg): Promise<Plan>;
  // Cloud only: what an org gets when no plan is cached and none can be fetched.
  freePlan(): Plan;
};

export type TUsageSource = "cloud" | "self-hosted";

export type TUsageSnapshot = {
  dimensionKey: string;
  value: number;
  // When it was counted. The server drops a second snapshot with the same time, so a recount needs a new one.
  observedAt: Date;
  source: TUsageSource;
};

// "no-license" and "not-priced" are final: nothing was recorded and resending won't change that.
export type TUsageSnapshotOutcome = "reported" | "no-license" | "not-priced";

// A metered fact for a sum or count meter. The server dedups on eventId, so a retry resends the same one.
export type TMeteringEvent = {
  eventId: string;
  dimensionKey: string;
  quantity: number;
  occurredAt: string;
};

// "rejected" is final for the whole batch; reason is for the log.
export type TMeteringEventsOutcome =
  | { status: "reported"; accepted: number; deduped: number }
  | { status: "rejected"; reason: string };

export type TLicenseServer = {
  // False when no License Server is configured, so usage isn't queued.
  isEnabled(): boolean;
  // False when usage can't be sent, which a plain-http License Server URL outside development also causes.
  canReportUsage(): boolean;
  // Throws only when worth retrying.
  reportSnapshot(orgId: string, snapshot: TUsageSnapshot): Promise<TUsageSnapshotOutcome>;
  // Throws only when worth retrying.
  reportEvents(orgId: string, events: TMeteringEvent[], source: TUsageSource): Promise<TMeteringEventsOutcome>;
  // Cloud only. Cancels the subscription right away and closes the licenses. Safe to repeat.
  deleteOrganization(orgId: string): Promise<TOrgDeletedResult>;
};

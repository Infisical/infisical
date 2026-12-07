import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { logger } from "@app/lib/logger";

import { TGatewayLoadCache, TGatewayScore } from "../services/dependencies";

// Key names and TTLs are frozen: pods of the previous release read and write the same keys.

// A reservation marks a gateway as chosen until its channel opens, so concurrent selections do not
// all read the same stale count and stampede one member.
const RESERVATION_TTL_SECONDS = 240;
// Must outlast a relay dial (100s) plus a gateway handshake (120s), or the window reopens.
const RESERVATION_HOLD_MS = 230_000;
const SUSPECT_TTL_SECONDS = 60;
const REPORTED_LOAD_TTL_SECONDS = 60;
const REPORTED_LOAD_MAX_AGE_MS = 35_000;

export class GatewayLoadCache implements TGatewayLoadCache {
  // Timestamps rather than a count, so channels opened since a gateway's last report can be added on top.
  private readonly openChannels = new Map<string, number[]>();

  private readonly reservationTimers = new Set<NodeJS.Timeout>();

  private readonly pendingReservations = new Map<string, NodeJS.Timeout[]>();

  constructor(private readonly keyStore: TDomainKeyStore) {}

  async recordReportedLoad(gatewayId: string, activeChannels: number): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.GatewayReportedLoad(gatewayId),
      REPORTED_LOAD_TTL_SECONDS,
      `${activeChannels}:${Date.now()}`
    );
  }

  channelOpened(gatewayId: string): void {
    const open = this.openChannels.get(gatewayId);
    if (open) open.push(Date.now());
    else this.openChannels.set(gatewayId, [Date.now()]);
    // The channel now carries the load the reservation stood in for; holding both double counts.
    const pending = this.pendingReservations.get(gatewayId);
    const timer = pending?.shift();
    if (timer) {
      clearTimeout(timer);
      this.reservationTimers.delete(timer);
      void this.releaseReservation(gatewayId);
    }
  }

  channelClosed(gatewayId: string): void {
    const open = this.openChannels.get(gatewayId);
    open?.shift();
    if (!open?.length) this.openChannels.delete(gatewayId);
  }

  async reserve(gatewayId: string): Promise<void> {
    try {
      // Same claim path as a selection, so the expiry is set only on the first increment. Refreshing
      // it every call means a busy key never elapses and a dead pod's reservations persist.
      await this.keyStore.claimLeastLoaded(
        [KeyStorePrefixes.GatewayLoadReservation(gatewayId)],
        [0],
        RESERVATION_TTL_SECONDS
      );
    } catch (err) {
      logger.debug({ err, gatewayId }, `Failed to reserve gateway capacity [gatewayId=${gatewayId}]`);
      return;
    }
    this.trackReservationRelease(gatewayId);
  }

  async claimLeastLoaded(candidates: { id: string; base: number }[]): Promise<string | undefined> {
    if (candidates.length === 0) return undefined;
    const idx = await this.keyStore.claimLeastLoaded(
      candidates.map((c) => KeyStorePrefixes.GatewayLoadReservation(c.id)),
      candidates.map((c) => c.base),
      RESERVATION_TTL_SECONDS
    );
    if (idx < 1 || idx > candidates.length) return undefined;
    const claimed = candidates[idx - 1].id;
    this.trackReservationRelease(claimed);
    return claimed;
  }

  async markSuspect(gatewayId: string): Promise<void> {
    try {
      await this.keyStore.setItemWithExpiry(KeyStorePrefixes.GatewaySuspect(gatewayId), SUSPECT_TTL_SECONDS, "1");
    } catch (err) {
      logger.debug({ err, gatewayId }, `Failed to mark gateway suspect [gatewayId=${gatewayId}]`);
      return;
    }
    logger.warn(
      { gatewayId },
      `Gateway marked suspect after transport failure [gatewayId=${gatewayId}] [ttlSeconds=${SUSPECT_TTL_SECONDS}]`
    );
  }

  async getScores(gatewayIds: string[]): Promise<Map<string, TGatewayScore>> {
    const scores = new Map<string, TGatewayScore>();
    if (gatewayIds.length === 0) return scores;

    const reported = await this.keyStore.getItemsPrimary(
      gatewayIds.map((id) => KeyStorePrefixes.GatewayReportedLoad(id))
    );
    const reportedCutoff = Date.now() - REPORTED_LOAD_MAX_AGE_MS;

    const parseStamped = (raw: string | null) => {
      if (!raw) return undefined;
      const [countStr, tsStr] = raw.split(":");
      const count = Number(countStr);
      const at = Number(tsStr);
      if (!Number.isFinite(count) || !Number.isFinite(at) || at < reportedCutoff) return undefined;
      return { count, at };
    };

    gatewayIds.forEach((gatewayId, idx) => {
      const report = parseStamped(reported[idx]);

      // Left at zero on purpose: selection refuses to compare a pool containing one, so a
      // platform-side count here would only look like a real occupancy without being one.
      let occupancy = 0;
      if (report) {
        // Without this every selection inside one report interval reads the same stale count.
        const openedSinceReport = (this.openChannels.get(gatewayId) ?? []).filter(
          (openedAt) => openedAt > report.at
        ).length;
        occupancy = report.count + openedSinceReport;
      }

      scores.set(gatewayId, {
        base: occupancy,
        reported: report !== undefined
      });
    });

    return scores;
  }

  async getSuspect(gatewayIds: string[]): Promise<Set<string>> {
    const suspect = new Set<string>();
    if (gatewayIds.length === 0) return suspect;
    const values = await this.keyStore.getItemsPrimary(gatewayIds.map((id) => KeyStorePrefixes.GatewaySuspect(id)));
    gatewayIds.forEach((gatewayId, idx) => {
      if (values[idx]) suspect.add(gatewayId);
    });
    return suspect;
  }

  stop(): void {
    for (const timer of this.reservationTimers) clearTimeout(timer);
    this.pendingReservations.clear();
    this.reservationTimers.clear();
    this.openChannels.clear();
  }

  private async releaseReservation(gatewayId: string): Promise<void> {
    try {
      await this.keyStore.decrementByOrDelete(KeyStorePrefixes.GatewayLoadReservation(gatewayId));
    } catch (err) {
      logger.debug({ err, gatewayId }, `Failed to release gateway reservation [gatewayId=${gatewayId}]`);
    }
  }

  private trackReservationRelease(gatewayId: string): void {
    const timer = setTimeout(() => {
      this.reservationTimers.delete(timer);
      const queue = this.pendingReservations.get(gatewayId);
      const idx = queue?.indexOf(timer) ?? -1;
      if (queue && idx >= 0) queue.splice(idx, 1);
      void this.releaseReservation(gatewayId);
    }, RESERVATION_HOLD_MS);
    timer.unref();
    this.reservationTimers.add(timer);
    const queue = this.pendingReservations.get(gatewayId);
    if (queue) queue.push(timer);
    else this.pendingReservations.set(gatewayId, [timer]);
  }
}

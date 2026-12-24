import crypto from "node:crypto";

import { OrgMembershipRole } from "@app/db/schemas";
import type { TDomainMailer } from "@app/domains/lib/mail";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import type { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { NotificationType, TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TServerAdminService, TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { chunkArray, groupBy } from "@app/lib/fn";
import { logger } from "@app/lib/logger";

import {
  GATEWAY_OFFLINE_BATCH_SIZE,
  GATEWAY_OFFLINE_EVENT,
  GATEWAY_RESOURCE_TYPE,
  TGatewayOfflinePayload
} from "../../../ce/services/helpers/gateway-events";
import { TGatewayOfflineClaim, TGatewayStore, TGatewayStores, TRelayStore } from "../dependencies";

const INSTANCE_RELAY_GROUP = "instance";

export type TGatewayHealthService = {
  // One event per claimed batch, committed with the claim, then the in-app bell to the org's admins.
  notifyOfflineGateways(): Promise<void>;
  // Mail for instance relays, the in-app bell for org relays; stamped only once notified.
  notifyStaleRelays(): Promise<void>;
  runHealthChecks(): Promise<void>;
};

export class GatewayHealthService implements TGatewayHealthService {
  constructor(
    private readonly gatewayStore: TGatewayStore,
    private readonly relayStore: TRelayStore,
    private readonly transactionRunner: TTransactionRunner<TGatewayStores>,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly membershipService: Pick<TMembershipService, "listUserRoleAssignmentsInOrgs">,
    private readonly userService: Pick<TUserService, "listUsersByIds">,
    private readonly inAppNotificationService: TInAppNotificationService,
    private readonly serverAdminService: Pick<TServerAdminService, "listServerAdminEmails">,
    private readonly mailer: TDomainMailer
  ) {}

  // A gateway failure skips the relay pass, as the legacy cron did.
  async runHealthChecks(): Promise<void> {
    await this.notifyOfflineGateways();
    await this.notifyStaleRelays();
  }

  async notifyOfflineGateways(): Promise<void> {
    const dueGateways = await this.gatewayStore.listOfflineDue();
    if (dueGateways.length === 0) return;

    logger.warn(
      { gatewayIds: dueGateways.map((g) => g.id) },
      "Found gateways that may be offline or unreachable. Sending notifications."
    );

    const gatewaysByOrg = groupBy(dueGateways, (gw) => gw.orgId);

    for (const [orgId, candidates] of Object.entries(gatewaysByOrg)) {
      const gateways: TGatewayOfflineClaim[] = [];
      for (const batch of chunkArray(candidates, GATEWAY_OFFLINE_BATCH_SIZE)) {
        try {
          // eslint-disable-next-line no-await-in-loop -- one short claim transaction per batch, in order
          const claimed = await this.claimAndEmit(
            orgId,
            batch.map((gw) => gw.id)
          );
          gateways.push(...claimed);
        } catch (error) {
          logger.error(error, `Failed to raise gateway offline alerts for organization [orgId=${orgId}]`);
        }
      }
      if (gateways.length > 0) {
        // eslint-disable-next-line no-await-in-loop -- orgs are notified one after another, as before
        await this.notifyGatewayAdmins(orgId, gateways);
      }
    }
  }

  async notifyStaleRelays(): Promise<void> {
    const unhealthyRelays = await this.relayStore.listHeartbeatStale();
    if (unhealthyRelays.length === 0) return;

    logger.warn(
      { relayIds: unhealthyRelays.map((r) => r.id) },
      "Found relays with last heartbeat over an hour ago. Sending notifications."
    );

    const relaysByOrg = groupBy(unhealthyRelays, (r) => r.orgId ?? INSTANCE_RELAY_GROUP);

    for (const [orgId, relays] of Object.entries(relaysByOrg)) {
      try {
        const relayNames = relays.map((r) => `"${r.name}"`).join(", ");
        // eslint-disable-next-line no-await-in-loop -- orgs are notified one after another, as before
        const notified = await (orgId === INSTANCE_RELAY_GROUP
          ? this.notifyInstanceRelayAdmins(relayNames)
          : this.notifyRelayAdmins(orgId, relayNames));
        if (notified) {
          // eslint-disable-next-line no-await-in-loop -- stamped only after this org was notified
          await this.relayStore.markHealthAlerted(
            relays.map((r) => r.id),
            new Date()
          );
        }
      } catch (error) {
        logger.error(error, `Failed to send relay health notifications for organization [orgId=${orgId}]`);
      }
    }
  }

  // The claim re-checks due-ness on the primary, so an overlapping run or a lagging replica cannot alert twice. Event
  // alerts are not deduped: never emit outside this claim.
  private claimAndEmit(orgId: string, gatewayIds: string[]): Promise<TGatewayOfflineClaim[]> {
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const claimed = await stores.gatewayStore.claimOfflineAlerts(gatewayIds);
      if (claimed.length > 0) {
        const payload: TGatewayOfflinePayload = {
          orgId,
          projectId: null,
          resourceType: GATEWAY_RESOURCE_TYPE,
          resourceId: null,
          targetIds: claimed.map((gateway) => gateway.id),
          gateways: claimed.map((gateway) => ({ id: gateway.id, lastSeenAt: gateway.lastSeenAt.toISOString() }))
        };
        await this.eventEmitterService
          .within(tx)
          .emit([{ id: crypto.randomUUID(), type: GATEWAY_OFFLINE_EVENT, data: payload }]);
      }
      return claimed;
    });
  }

  // The org's admins whose own membership is not an invitation, active or not, ghosts left out: who the legacy alert
  // reached. Access Control also skips a null status, which a user's org membership never has (the legacy
  // org_memberships.status was NOT NULL and was copied over).
  private async listNotifiableAdminUserIds(orgId: string): Promise<string[]> {
    const assignments = await this.membershipService.listUserRoleAssignmentsInOrgs({
      orgIds: [orgId],
      role: OrgMembershipRole.Admin
    });
    const users = await this.userService.listUsersByIds([...new Set(assignments.map(({ userId }) => userId))]);
    return users.map(({ id }) => id);
  }

  // Best-effort: a failed send is logged, not retried.
  private async notifyGatewayAdmins(orgId: string, gateways: TGatewayOfflineClaim[]): Promise<void> {
    try {
      const adminUserIds = await this.listNotifiableAdminUserIds(orgId);
      if (adminUserIds.length === 0) {
        logger.warn({ orgId }, "Organization has no admins to notify about unhealthy gateway.");
        return;
      }

      const gatewayNames = gateways.map((g) => `"${g.name}"`).join(", ");
      const body = `The following gateway(s) in your organization may be offline or unreachable: ${gatewayNames}. Please check their status.`;

      await this.inAppNotificationService.createUserNotifications(
        adminUserIds.map((userId) => ({
          userId,
          orgId,
          type: NotificationType.GATEWAY_HEALTH_ALERT,
          title: "Gateway Health Alert",
          body,
          link: `/organizations/${orgId}/networking`
        }))
      );
    } catch (error) {
      logger.error(error, `Failed to send gateway health notifications for organization [orgId=${orgId}]`);
    }
  }

  // Stamped even with no server admin to mail, as before.
  private async notifyInstanceRelayAdmins(relayNames: string): Promise<boolean> {
    const recipients = await this.serverAdminService.listServerAdminEmails();
    if (recipients.length > 0) {
      await this.mailer.sendMail({
        recipients,
        subjectLine: "Relay Health Alert",
        substitutions: {
          type: "instance-relay",
          names: relayNames
        },
        template: SmtpTemplates.HealthAlert
      });
    }
    return true;
  }

  // An org with no admins is left unstamped, so its relays are alerted once it has one.
  private async notifyRelayAdmins(orgId: string, relayNames: string): Promise<boolean> {
    const adminUserIds = await this.listNotifiableAdminUserIds(orgId);
    if (adminUserIds.length === 0) return false;

    const body = `The following relay(s) in your organization may be offline as they haven't reported a heartbeat in over an hour: ${relayNames}. Please check their status.`;

    await this.inAppNotificationService.createUserNotifications(
      adminUserIds.map((userId) => ({
        userId,
        orgId,
        type: NotificationType.RELAY_HEALTH_ALERT,
        title: "Relay Health Alert",
        body,
        link: `/organizations/${orgId}/networking`
      }))
    );
    return true;
  }
}

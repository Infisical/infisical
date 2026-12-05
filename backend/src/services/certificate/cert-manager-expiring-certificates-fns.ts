import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { TDeliveredTarget } from "@app/domains/platform/alerting/ce/module";
import { CertStatus } from "@app/services/certificate/certificate-types";

export const MAX_EXPIRING_CERTIFICATES_PER_RUN = 1000;

export type TExpiringCertificatesScan = {
  alertBeforeInterval: string;
  leadInterval: string;
  asOf: Date;
  // From Alerting's listDeliveredTargets for the alert's enabled channels: the certificates every one of them
  // delivered in the kept history.
  delivered: TDeliveredTarget[];
};

// Certificates no channel has fully been told about come first, soonest expiry first. The rest of the cap goes to
// certificates every channel delivered, but not all of them inside the dedup window, least recently delivered first.
export const scanExpiringCertificates = async <T>(
  selectCertificates: () => Knex.QueryBuilder,
  { alertBeforeInterval, leadInterval, asOf, delivered }: TExpiringCertificatesScan
): Promise<T[]> => {
  const selectDue = () =>
    selectCertificates()
      .whereNot(`${TableName.Certificate}.status`, CertStatus.REVOKED)
      .whereNull(`${TableName.Certificate}.deletedAt`)
      .whereRaw(`"${TableName.Certificate}"."notAfter" > ?::timestamptz`, [asOf])
      .whereRaw(`"${TableName.Certificate}"."notAfter" <= ?::timestamptz + ?::interval + ?::interval`, [
        asOf,
        alertBeforeInterval,
        leadInterval
      ]);

  const notFullyNotified = (await selectDue()
    .whereRaw(`"${TableName.Certificate}".id::text <> ALL(?::text[])`, [delivered.map((target) => target.targetId)])
    .orderBy(`${TableName.Certificate}.notAfter`, "asc")
    .limit(MAX_EXPIRING_CERTIFICATES_PER_RUN)) as T[];
  if (notFullyNotified.length >= MAX_EXPIRING_CERTIFICATES_PER_RUN) return notFullyNotified;

  const outsideWindow = delivered.filter((target) => !target.deliveredOnEveryChannelSince);
  if (outsideWindow.length === 0) return notFullyNotified;

  const leastRecentlyNotified = (await selectDue()
    .joinRaw(
      `inner join unnest(?::text[], ?::timestamptz[]) as "lastDelivered"("targetId", "lastDeliveredAt") on "lastDelivered"."targetId" = "${TableName.Certificate}".id::text`,
      [
        outsideWindow.map((target) => target.targetId),
        outsideWindow.map((target) => new Date(target.lastDeliveredAt).toISOString())
      ]
    )
    .orderBy("lastDelivered.lastDeliveredAt", "asc")
    .orderBy(`${TableName.Certificate}.notAfter`, "asc")
    .limit(MAX_EXPIRING_CERTIFICATES_PER_RUN - notFullyNotified.length)) as T[];

  return [...notFullyNotified, ...leastRecentlyNotified];
};

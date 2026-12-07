import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { AlertRunStatus, TAlreadyAlertedFilter } from "@app/services/alert/alert-types";
import { CertStatus } from "@app/services/certificate/certificate-types";

export const MAX_EXPIRING_CERTIFICATES_PER_RUN = 1000;

export type TExpiringCertificatesScan = {
  alertBeforeInterval: string;
  leadInterval: string;
  asOf: Date;
  alreadyAlerted: TAlreadyAlertedFilter;
};

type TColumn = { table: string; column: string };

// What a scan reads: the target's id (also its alert history targetId), its expiry, and which rows still count.
export type TExpiringTargetColumns = {
  id: TColumn;
  notAfter: TColumn;
  whereLive: (query: Knex.QueryBuilder) => Knex.QueryBuilder;
};

const CERTIFICATE_COLUMNS: TExpiringTargetColumns = {
  id: { table: TableName.Certificate, column: "id" },
  notAfter: { table: TableName.Certificate, column: "notAfter" },
  whereLive: (query) =>
    query
      .whereNot(`${TableName.Certificate}.status`, CertStatus.REVOKED)
      .whereNull(`${TableName.Certificate}.deletedAt`)
};

export const scanExpiringCertificates = async <T>(
  reader: Knex,
  selectCertificates: () => Knex.QueryBuilder,
  { alertBeforeInterval, leadInterval, asOf, alreadyAlerted }: TExpiringCertificatesScan,
  columns: TExpiringTargetColumns = CERTIFICATE_COLUMNS
): Promise<T[]> => {
  const { alertId, channelIds, since } = alreadyAlerted;
  const idRef = `"${columns.id.table}"."${columns.id.column}"`;
  const notAfterRaw = `"${columns.notAfter.table}"."${columns.notAfter.column}"`;
  const notAfterRef = `${columns.notAfter.table}.${columns.notAfter.column}`;

  const selectDue = () =>
    columns
      .whereLive(selectCertificates())
      .whereRaw(`${notAfterRaw} > ?::timestamptz`, [asOf])
      .whereRaw(`${notAfterRaw} <= ?::timestamptz + ?::interval + ?::interval`, [
        asOf,
        alertBeforeInterval,
        leadInterval
      ]);

  const deliveredOnEveryChannel = reader(`${TableName.AlertHistory} as deliveredHist`)
    .join(`${TableName.AlertHistoryTarget} as deliveredTgt`, "deliveredHist.id", "deliveredTgt.alertHistoryId")
    .where("deliveredHist.alertId", alertId)
    .where("deliveredTgt.status", AlertRunStatus.SUCCESS)
    .whereIn("deliveredTgt.channelId", channelIds)
    .groupBy("deliveredTgt.targetId")
    .havingRaw(`count(distinct "deliveredTgt"."channelId") >= ?`, [channelIds.length]);

  const notFullyNotified = (await selectDue()
    .whereRaw(`${idRef}::text not in (?)`, [deliveredOnEveryChannel.clone().select("deliveredTgt.targetId")])
    .orderBy(notAfterRef, "asc")
    .limit(MAX_EXPIRING_CERTIFICATES_PER_RUN)) as T[];
  if (notFullyNotified.length >= MAX_EXPIRING_CERTIFICATES_PER_RUN) return notFullyNotified;

  const deliveredChannelCountSince = reader(`${TableName.AlertHistory} as hist`)
    .join(`${TableName.AlertHistoryTarget} as tgt`, "hist.id", "tgt.alertHistoryId")
    .where("hist.alertId", alertId)
    .where("hist.triggeredAt", ">=", since)
    .where("tgt.status", AlertRunStatus.SUCCESS)
    .whereIn("tgt.channelId", channelIds)
    .whereRaw(`"tgt"."targetId" = ${idRef}::text`)
    .countDistinct("tgt.channelId");
  const leastRecentlyNotified = (await selectDue()
    .joinRaw(`inner join (?) as "lastDelivered" on "lastDelivered"."targetId" = ${idRef}::text`, [
      deliveredOnEveryChannel
        .clone()
        .select("deliveredTgt.targetId")
        .max("deliveredHist.triggeredAt as lastDeliveredAt")
    ])
    .whereRaw("(?) < ?", [deliveredChannelCountSince, channelIds.length])
    .orderBy("lastDelivered.lastDeliveredAt", "asc")
    .orderBy(notAfterRef, "asc")
    .limit(MAX_EXPIRING_CERTIFICATES_PER_RUN - notFullyNotified.length)) as T[];

  return [...notFullyNotified, ...leastRecentlyNotified];
};

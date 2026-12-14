import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { TDeliveredTarget } from "@app/domains/platform/alerting/ce/module";
import { CertStatus } from "@app/services/certificate/certificate-types";

export const MAX_EXPIRING_CERTIFICATES_PER_RUN = 1000;

export const EXPIRING_CERTIFICATES_SCAN_PAGE_SIZE = 5000;

export type TExpiringCertificatesScan = {
  alertBeforeInterval: string;
  leadInterval: string;
  asOf: Date;
  // Alerting's listDeliveredTargets for the alert's enabled channels, asked about one page of due certificates at a
  // time: the ones every channel delivered in the kept history.
  listDelivered: (certificateIds: string[]) => Promise<TDeliveredTarget[]>;
  pageSize?: number;
};

type TColumn = { table: string; column: string };

// What a scan reads: the target's id (also its alert history targetId), its expiry, which rows still count, and how to
// find the target id on a selected row.
export type TExpiringTargetColumns<T> = {
  id: TColumn;
  notAfter: TColumn;
  whereLive: (query: Knex.QueryBuilder) => Knex.QueryBuilder;
  targetIdOf: (row: T) => string;
};

const certificateColumns = <T extends { id: string }>(): TExpiringTargetColumns<T> => ({
  id: { table: TableName.Certificate, column: "id" },
  notAfter: { table: TableName.Certificate, column: "notAfter" },
  whereLive: (query) =>
    query
      .whereNot(`${TableName.Certificate}.status`, CertStatus.REVOKED)
      .whereNull(`${TableName.Certificate}.deletedAt`),
  targetIdOf: (row) => row.id
});

// `id` is the target id, whichever column holds it.
type TDueCertificate = { id: string; notAfter: Date };

type TResendCandidate = { id: string; lastDeliveredAt: number; dueOrder: number };

const leastRecentlyDeliveredFirst = (candidates: TResendCandidate[]) =>
  candidates.sort((a, b) => a.lastDeliveredAt - b.lastDeliveredAt || a.dueOrder - b.dueOrder);

// Certificates no channel has fully been told about come first, soonest expiry first. The rest of the cap goes to
// certificates every channel delivered, but not all of them inside the dedup window, least recently delivered first.
// Due certificates are read in pages so the delivery history is only ever asked about one page of them. `columns`
// defaults to certificates rows; another target (a CA's current certificate) names its own.
export const scanExpiringCertificates = async <T extends { id: string }>(
  selectCertificates: () => Knex.QueryBuilder,
  {
    alertBeforeInterval,
    leadInterval,
    asOf,
    listDelivered,
    pageSize = EXPIRING_CERTIFICATES_SCAN_PAGE_SIZE
  }: TExpiringCertificatesScan,
  columns: TExpiringTargetColumns<T> = certificateColumns<T>()
): Promise<T[]> => {
  const idRef = `"${columns.id.table}"."${columns.id.column}"`;
  const notAfterRaw = `"${columns.notAfter.table}"."${columns.notAfter.column}"`;
  const selectDue = () =>
    columns
      .whereLive(selectCertificates())
      .whereRaw(`${notAfterRaw} > ?::timestamptz`, [asOf])
      .whereRaw(`${notAfterRaw} <= ?::timestamptz + ?::interval + ?::interval`, [
        asOf,
        alertBeforeInterval,
        leadInterval
      ]);

  const owed: string[] = [];
  let resend: TResendCandidate[] = [];
  let dueOrder = 0;
  let after: TDueCertificate | undefined;

  while (owed.length < MAX_EXPIRING_CERTIFICATES_PER_RUN) {
    const pageQuery = selectDue()
      .clearSelect()
      .select(
        `${columns.id.table}.${columns.id.column} as id`,
        `${columns.notAfter.table}.${columns.notAfter.column} as notAfter`
      );
    if (after) {
      void pageQuery.whereRaw(`(${notAfterRaw}, ${idRef}) > (?::timestamptz, ?::uuid)`, [after.notAfter, after.id]);
    }
    // eslint-disable-next-line no-await-in-loop -- pages follow a cursor
    const page = (await pageQuery
      .orderBy(`${columns.notAfter.table}.${columns.notAfter.column}`, "asc")
      .orderBy(`${columns.id.table}.${columns.id.column}`, "asc")
      .limit(pageSize)) as TDueCertificate[];
    if (!page.length) break;

    // eslint-disable-next-line no-await-in-loop -- pages follow a cursor
    const delivered = new Map((await listDelivered(page.map((row) => row.id))).map((t) => [t.targetId, t]));
    for (const certificate of page) {
      const target = delivered.get(certificate.id);
      if (!target) {
        owed.push(certificate.id);
        if (owed.length >= MAX_EXPIRING_CERTIFICATES_PER_RUN) break;
      } else if (!target.deliveredOnEveryChannelSince) {
        resend.push({
          id: certificate.id,
          lastDeliveredAt: new Date(target.lastDeliveredAt).getTime(),
          dueOrder
        });
      }
      dueOrder += 1;
    }
    if (resend.length > 2 * MAX_EXPIRING_CERTIFICATES_PER_RUN) {
      resend = leastRecentlyDeliveredFirst(resend).slice(0, MAX_EXPIRING_CERTIFICATES_PER_RUN);
    }

    if (page.length < pageSize) break;
    after = page[page.length - 1];
  }

  const chosen = [
    ...owed,
    ...leastRecentlyDeliveredFirst(resend)
      .slice(0, MAX_EXPIRING_CERTIFICATES_PER_RUN - owed.length)
      .map((candidate) => candidate.id)
  ];
  if (!chosen.length) return [];

  const rows = (await selectDue().whereRaw(`${idRef} = ANY(?::uuid[])`, [chosen])) as T[];
  const position = new Map(chosen.map((id, index) => [id, index]));
  return rows.sort((a, b) => (position.get(columns.targetIdOf(a)) ?? 0) - (position.get(columns.targetIdOf(b)) ?? 0));
};

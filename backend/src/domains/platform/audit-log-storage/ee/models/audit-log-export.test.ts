import {
  AuditLogEventClass,
  EventType,
  type TAuditLogExportFormat
} from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { AuditLogExport, AuditLogExportFormat, type TAuditLogExportRow } from "./audit-log-export";

const baseRow = {
  id: "log-1",
  orgId: "org-1",
  projectId: "proj-1",
  projectName: "=SUM(A1)",
  ipAddress: "+cmd",
  userAgent: 'hello, "world"\nline2',
  userAgentType: "-cli",
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  event: { type: EventType.CREATE_SECRET, class: AuditLogEventClass.Management, metadata: { secretKey: "DB_URL" } }
};

describe("AuditLogExport", () => {
  test("should name the same formats the audit log catalog records", () => {
    expectTypeOf<`${AuditLogExportFormat}`>().toEqualTypeOf<TAuditLogExportFormat>();
  });

  test("should quote CSV cells a spreadsheet would run as formulas, and escape quotes and line breaks", () => {
    // Setup
    const row: TAuditLogExportRow = {
      ...baseRow,
      id: "@evil",
      actor: { type: ActorType.USER, metadata: { userId: "\tuser-1", email: "john.smith@example.com" } }
    };

    // Action
    const csv = AuditLogExport.formatterOf(AuditLogExportFormat.Csv).formatRow(row, 0);

    // Assert
    expect(csv).toContain("'@evil,");
    expect(csv).toContain(",'=SUM(A1),");
    expect(csv).toContain(",'+cmd,");
    expect(csv).toContain(",'-cli,");
    expect(csv).toContain(",'\tuser-1,");
    expect(csv).toContain('"hello, ""world""\nline2"');
  });

  test("should label an ACME account and a KMIP server by the id their actor type keeps", () => {
    // Setup
    const acmeRow: TAuditLogExportRow = {
      ...baseRow,
      projectName: null,
      actor: { type: ActorType.ACME_ACCOUNT, metadata: { profileId: "profile-1", accountId: "account-2" } }
    };
    const kmipRow: TAuditLogExportRow = {
      ...baseRow,
      id: "log-2",
      projectName: "\uFF1D1+1",
      ipAddress: "\uFF0Bcmd",
      userAgentType: "\uFF0Dcli",
      actor: { type: ActorType.KMIP_SERVER, metadata: { kmipServerId: "\uFF20kmip-9" } }
    };
    const csvFormatter = AuditLogExport.formatterOf(AuditLogExportFormat.Csv);

    // Action
    const acmeCsv = csvFormatter.formatRow(acmeRow, 1);
    const kmipCsv = csvFormatter.formatRow(kmipRow, 2);

    // Assert
    expect(acmeCsv).toContain(",proj-1,,create-secret,");
    expect(acmeCsv).toContain(",acmeAccount,account-2,account-2,");
    expect(kmipCsv).toContain(",'\uFF1D1+1,");
    expect(kmipCsv).toContain(",'\uFF0Bcmd,");
    expect(kmipCsv).toContain(",'\uFF0Dcli,");
    expect(kmipCsv).toContain(",kmipServer,'\uFF20kmip-9,'\uFF20kmip-9,");
  });

  test("should name the file by the format and the UTC day", () => {
    expect(AuditLogExport.filenameOf(AuditLogExportFormat.Csv, new Date("2026-12-18T00:00:00.000Z"))).toBe(
      "audit-logs-2026-12-18.csv"
    );
  });
});

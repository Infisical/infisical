import { describe, expect, test } from "vitest";

import { PkiSync, PkiSyncExportFormat } from "@app/hooks/api/pkiSyncs";

import { getKeystoreFieldIssues } from "./pki-sync-schema";

describe("getKeystoreFieldIssues", () => {
  const issuesFor = (exportFormat: PkiSyncExportFormat, exportPassword: string) =>
    getKeystoreFieldIssues(
      {
        destination: PkiSync.WindowsServer,
        syncOptions: { exportFormat },
        credentials: { exportPassword }
      },
      { requirePassword: true }
    );

  test("refuses a non-ASCII PKCS#12 password on the password field", () => {
    expect(issuesFor(PkiSyncExportFormat.Pkcs12, "Pässwörd-1234")).toEqual([
      {
        path: ["credentials", "exportPassword"],
        message:
          "PKCS#12 (.p12/.pfx) keystores need an ASCII-only password, with no characters like ä, é or €"
      }
    ]);
  });

  test("accepts an ASCII PKCS#12 password", () => {
    expect(issuesFor(PkiSyncExportFormat.Pkcs12, "Export-Pass-123!")).toEqual([]);
  });

  test("leaves JKS passwords as they are", () => {
    expect(issuesFor(PkiSyncExportFormat.Jks, "Pässwörd-1234")).toEqual([]);
  });
});

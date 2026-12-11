import { describe, expect, test } from "vitest";

import { getPkiSyncCertificateCap } from "./pki-sync-filter-fns";

const untouchedBinding = { siteName: "", ipAddress: "*", port: 443, hostname: "", sni: false };
const binding = { ...untouchedBinding, siteName: "Default Web Site" };

const cap = (iisBindings: unknown[]) =>
  getPkiSyncCertificateCap({
    syncOptions: { certificateNameSchema: "{{commonName}}", iisBindings }
  });

describe("getPkiSyncCertificateCap with IIS bindings", () => {
  test("a filled binding holds the sync to one certificate", () => {
    expect(cap([binding])).toBe(1);
    expect(cap([untouchedBinding, binding])).toBe(1);
  });

  test("binding rows left empty do not limit the sync", () => {
    expect(cap([])).toBeUndefined();
    expect(cap([untouchedBinding, untouchedBinding])).toBeUndefined();
  });
});

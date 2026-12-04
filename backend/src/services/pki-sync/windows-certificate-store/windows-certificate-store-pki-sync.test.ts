import { PkiSync } from "../pki-sync-enums";
import {
  assertPkiSyncCanHoldCertificateCount,
  doesPkiSyncRunKeepLocksAlive,
  getPkiSyncCertificateCap,
  isPkiSyncSerialisedPerConnection
} from "../pki-sync-fns";
import { buildHostCommandContext, HostCommandKind } from "../pki-sync-host-command-fns";
import {
  WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES,
  WINDOWS_RUN_COMMAND_MAX_CHARS
} from "./windows-certificate-store-pki-sync-constants";
import {
  planBindingRelease,
  planInstalledCleanup,
  readDestinationState,
  replacedThumbprints,
  recordConfiguredBindings
} from "./windows-certificate-store-pki-sync-fns";
import {
  CreateWindowsCertificateStorePkiSyncSchema,
  UpdateWindowsCertificateStorePkiSyncSchema,
  WindowsCertificateStorePkiSyncOptionsSchema
} from "./windows-certificate-store-pki-sync-schemas";
import {
  buildStoreInstallScript,
  buildStoreRemoveScript,
  buildStoreSecretScript,
  parseStoreSyncResult,
  STORE_SYNC_RESULT_MARKER
} from "./windows-certificate-store-pki-sync-script";

const options = (overrides: Record<string, unknown>) =>
  WindowsCertificateStorePkiSyncOptionsSchema.safeParse({ certificateNameSchema: "{{commonName}}", ...overrides });

const binding = { siteName: "Default Web Site", ipAddress: "*", port: 443, sni: false };

const installInput = {
  pfxBase64: "A".repeat(3600),
  secretFile: "infisical-pki-sync-sync-0123",
  thumbprint: "7DC4FCD18CA76BAECC8C65B21DC597BEFE426941",
  store: "My",
  friendlyName: "o'neil.example.com",
  allowExport: false,
  accounts: ["CORP\\svc-web"],
  revoke: ["CORP\\svc-old"],
  bindings: [{ ...binding, hostname: "" }],
  managed: [],
  replaces: []
};

describe("Windows Server IIS options", () => {
  test("accepts a sync with no bindings", () => {
    expect(options({}).success).toBe(true);
  });

  test("defaults a binding to every address on port 443", () => {
    const parsed = options({ iisBindings: [{ siteName: "Default Web Site" }] });
    expect(parsed.success && parsed.data.iisBindings?.[0]).toMatchObject({ ipAddress: "*", port: 443, sni: false });
  });

  test("requires a hostname when SNI is on", () => {
    expect(options({ iisBindings: [{ ...binding, sni: true }] }).success).toBe(false);
    expect(options({ iisBindings: [{ ...binding, sni: true, hostname: "shop.example.com" }] }).success).toBe(true);
  });

  test("rejects an IP address that is not * or IPv4", () => {
    expect(options({ iisBindings: [{ ...binding, ipAddress: "10.0.0.300" }] }).success).toBe(false);
    expect(options({ iisBindings: [{ ...binding, ipAddress: "::1" }] }).success).toBe(false);
    expect(options({ iisBindings: [{ ...binding, ipAddress: "10.0.0.5" }] }).success).toBe(true);
  });

  test("rejects the same binding listed twice", () => {
    expect(options({ iisBindings: [binding, { ...binding }] }).success).toBe(false);
    expect(options({ iisBindings: [binding, { ...binding, hostname: "other.example.com" }] }).success).toBe(true);
  });

  test("rejects the same binding listed with SNI on and off", () => {
    const shop = { ...binding, hostname: "shop.example.com" };
    const parsed = options({ iisBindings: [shop, { ...shop, sni: true }] });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toBe("Binding *:443:shop.example.com is listed twice");
    expect(options({ iisBindings: [shop, { ...shop, sni: true, hostname: "other.example.com" }] }).success).toBe(true);
  });

  test("rejects host command variables that name files", () => {
    expect(options({ postSyncCommand: "Write-Output {{commonName}}" }).success).toBe(true);
    expect(options({ postSyncCommand: "Get-Item {{certificatePath}}" }).success).toBe(false);
    expect(options({ healthCheckCommand: "Test-Path {{certificateDirectory}}" }).success).toBe(false);
  });

  test("rejects a key access account with shell characters", () => {
    expect(options({ privateKeyAccess: [{ identity: "CORP\\svc-web" }] }).success).toBe(true);
    expect(options({ privateKeyAccess: [{ identity: "a'; Remove-Item C:\\" }] }).success).toBe(false);
  });
});

describe("Windows Server IIS certificate cap", () => {
  const withBindings = { certificateNameSchema: "{{commonName}}", iisBindings: [binding] };
  const withoutBindings = { certificateNameSchema: "{{commonName}}" };

  test("a sync with IIS bindings holds one certificate", () => {
    expect(getPkiSyncCertificateCap(PkiSync.WindowsCertificateStore, withBindings, {})).toBe(1);
    expect(() => assertPkiSyncCanHoldCertificateCount(PkiSync.WindowsCertificateStore, withBindings, {}, 2)).toThrow(
      /holds exactly one certificate/
    );
  });

  test("a host command naming one certificate is refused with advice this sync accepts", () => {
    const named = { certificateNameSchema: "{{commonName}}", postSyncCommand: "Write-Output {{commonName}}" };
    expect(() => assertPkiSyncCanHoldCertificateCount(PkiSync.WindowsCertificateStore, named, {}, 2)).toThrow(
      "This sync's post-sync command uses {{commonName}}. A variable that names one certificate can only be used on a sync with a single certificate linked. Remove it, or link a single certificate."
    );
    expect(() => assertPkiSyncCanHoldCertificateCount(PkiSync.WindowsServer, named, {}, 2)).toThrow(
      "Use {{certificateFiles}} or {{certificateDirectory}} to write a command that covers every certificate in the run."
    );
  });

  test("a run with several certificates refuses a command naming one, suggesting only variables this sync has", () => {
    const run = (unavailableVariables?: typeof WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES) => () =>
      buildHostCommandContext({
        kind: HostCommandKind.PostSync,
        command: "Write-Output {{commonName}}",
        destinationDirectory: "",
        certificates: [
          { paths: [], commonName: "a.example.com" },
          { paths: [], commonName: "b.example.com" }
        ],
        unavailableVariables
      });
    expect(run(WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES)).toThrow(
      /delivered 2 certificates\. Narrow this sync's filters to one certificate\.$/
    );
    expect(run()).toThrow(/Narrow this sync's filters to one certificate, or use \{\{certificateFiles\}\} instead\.$/);
  });

  test("a store-only sync holds any number", () => {
    expect(getPkiSyncCertificateCap(PkiSync.WindowsCertificateStore, withoutBindings, {})).toBeUndefined();
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.WindowsCertificateStore, withoutBindings, {}, 5)
    ).not.toThrow();
  });
});

describe("Windows Server IIS scripts", () => {
  test("passes every input as one JSON literal, with quotes doubled", () => {
    const script = buildStoreInstallScript(installInput);
    const firstLine = script.split("\n")[0];
    expect(firstLine.startsWith("$In = ConvertFrom-Json '")).toBe(true);
    expect(firstLine).toContain("o''neil.example.com");
    expect(script.split("o''neil").length).toBe(2);
  });

  test("leaves no template placeholders and reports with the result marker", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).not.toContain("${");
    expect(script).toContain("{4dc3e181-e14b-4a21-b022-59fc669b0914}");
    expect(script).toContain(`Write-Output ('${STORE_SYNC_RESULT_MARKER}'`);
  });

  test("fits the Gateway's limit with a 4096-bit key and the maximum bindings", () => {
    const script = buildStoreInstallScript({
      ...installInput,
      pfxBase64: "A".repeat(5600),
      bindings: Array.from({ length: 50 }, (_, i) => ({ ...binding, hostname: `site${i}.example.com`, sni: true }))
    });
    expect(script.length).toBeLessThan(WINDOWS_RUN_COMMAND_MAX_CHARS);
  });

  test("bounds every wait in the verify step, so the rollback runs before the Gateway's 90-second limit", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toContain(".Wait(3000)");
    expect(script).toContain("$stream.ReadTimeout = 3000");
    expect(script).toContain("$stream.WriteTimeout = 3000");
    expect(script).toContain("$verifyClock.Elapsed.TotalSeconds -lt 60");
    expect(script).not.toContain("$tcp.Connect(");
  });

  test("the install script reads which bindings hold a certificate before it switches any", () => {
    const script = buildStoreInstallScript(installInput);
    const read = script.indexOf("$hadCertificate[$k] = [bool](Get-SslEntry $k)");
    const firstSwitch = script.indexOf("for ($i = 0; $i -lt $Bindings.Count; $i++)", read);
    expect(read).toBeGreaterThan(-1);
    expect(firstSwitch).toBeGreaterThan(read);
    expect(script).toContain("if (-not $created -and -not $hadCertificate[$sslKey]) { $Result.unboundBindings += $i }");
  });

  test("the removal script reads which bindings hold the sync's certificate before it releases any", () => {
    const script = buildStoreRemoveScript({ retire: [], release: [], managed: [] });
    const read = script.indexOf("$heldManaged[$k] = [bool]($e -and ($Managed -contains $e.Thumb))");
    const firstRelease = script.indexOf("for ($i = 0; $i -lt $release.Count; $i++)", read);
    expect(read).toBeGreaterThan(-1);
    expect(firstRelease).toBeGreaterThan(read);
    expect(script).toContain("if ($heldManaged[$key]) {");
  });

  test("the .pfx password travels in its own command, which names no certificate class", () => {
    const secret = buildStoreSecretScript({ secretFile: "infisical-pki-sync-sync-0123", secret: "p@ss'word" });
    expect(secret).toContain("p@ss''word");
    expect(secret).not.toContain("Cryptography");
    const install = buildStoreInstallScript(installInput);
    expect(install).not.toContain("pfxPassword");
    expect(install).toContain("Get-Content -LiteralPath $SecretPath -Raw");
    const path = "$SecretPath = $env:LOCALAPPDATA + '\\Temp\\' + $In.secretFile";
    expect(secret).toContain(path);
    expect(install).toContain(path);
  });

  test("the .pfx password is staged only in the account's own profile, in a file that did not exist", () => {
    const secret = buildStoreSecretScript({ secretFile: "infisical-pki-sync-sync-0123", secret: "pw" });
    const order = [
      "if (-not $env:LOCALAPPDATA -or $env:USERPROFILE -eq $DefaultProfile) { throw",
      "try { New-Item -ItemType File -Path $SecretPath -Value $In.secret | Out-Null }"
    ].map((step) => secret.indexOf(step));
    order.forEach((index) => expect(index).toBeGreaterThan(-1));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(secret).not.toMatch(/Set-Content|Add-Content|Out-File|WriteAllText|Delete/);
    expect(secret.match(/New-Item/g)).toHaveLength(1);
    expect(secret).not.toMatch(/New-Item[^\n]*-Force/);
  });

  test("the install deletes the password file it read and nothing else", () => {
    const install = buildStoreInstallScript(installInput);
    expect(install).toContain("try { [IO.File]::Delete($SecretPath) } catch { }");
    expect(install).not.toContain("[IO.Directory]::Delete");
  });

  test("the preflight refuses a binding whose SNI mode in IIS differs from the sync's", () => {
    expect(buildStoreInstallScript(installInput)).toContain(
      "if ($wb -and ([bool](([int]$wb.sslFlags) -band 1)) -ne [bool]$b.sni) {"
    );
  });

  test("another program listening on the port blocks the binding, whichever address it listens on", () => {
    expect(buildStoreInstallScript(installInput)).toContain(
      "-State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -ne 4 } | Select-Object -First 1"
    );
  });

  test("a copy already in the store takes the sync's current name", () => {
    expect(buildStoreInstallScript(installInput)).toContain(
      "} elseif ($found[0].FriendlyName -ne $In.friendlyName) { $found[0].FriendlyName = $In.friendlyName }"
    );
  });

  test("key access is taken back from accounts no longer listed, also when none are listed", () => {
    const script = buildStoreInstallScript({ ...installInput, accounts: [] });
    expect(script).toContain('"revoke":["CORP\\\\svc-old"]');
    expect(script).toContain("if ($accounts.Count -gt 0 -or $revoke.Count -gt 0) {");
  });

  test("taking key access back removes the Read the sync added and leaves the account's other rights", () => {
    const script = buildStoreInstallScript(installInput);
    // Windows merges the Read the sync adds into an account's own Allow rule, so a rule is never matched whole.
    expect(script).toContain("[void]$acl.RemoveAccessRule((New-Object $FileRule($sid, 'Read', 'Allow')))");
    expect(script).not.toContain("RemoveAccessRuleSpecific");
  });

  test("key access is given only to an account whose own rules on the key don't already allow Read, and reported", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toContain("$acl.GetAccessRules($true, $false, $SidType)");
    expect(script).toContain("if (($held -band $granted) -eq $granted) { continue }");
    expect(script).toContain("$Result.grantedKeyAccess += $a");
  });

  test("the install script reports what it changed even when a later step fails", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toMatch(
      /try \{[\s\S]*# Step 1: preflight[\s\S]*\} finally \{\s*Write-Output \('INFISICAL_STORE_SYNC_RESULT='/
    );
  });

  test("taking key access back skips only an account that no longer exists, and fails the run on any other error", () => {
    const script = buildStoreInstallScript(installInput);
    const revokeLoop = script.slice(
      script.indexOf("foreach ($a in $revoke) {"),
      script.indexOf("foreach ($a in $accounts) {")
    );
    expect(revokeLoop).not.toMatch(/catch\s*\{\s*\}/);
    expect(revokeLoop).toContain("if ($e -is [System.Security.Principal.IdentityNotMappedException]) { continue }");
    expect(revokeLoop).toContain(
      "throw ('Access to the private key could not be removed from account ''' + $a + ''': ' + $e.Message.TrimEnd('.') + '. Sync again.')"
    );
  });

  test("netsh output the script can't read stops the run instead of counting as no bindings", () => {
    const remove = buildStoreRemoveScript({ retire: [], release: [], managed: [] });
    expect(remove).toContain(
      "if ($r.Code -ne 0 -or $entries.Count -ne [regex]::Matches($r.Out, $HashLine).Count) { throw $UnreadableBindings }"
    );
    expect(remove).toContain("if (-not $entry -and $r.Out -match $HashLine) { throw $UnreadableBindings }");
  });

  test("the install script reads every HTTP.sys entry only when there is a replaced certificate to follow", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script.match(/Get-AllSslEntries/g)).toHaveLength(2);
    expect(script).toContain("if ($Replaces.Count -gt 0) { $sslEntries = Get-AllSslEntries }");
    expect(script).toContain("foreach ($e in $sslEntries) {");
  });

  test("the removal script reads every HTTP.sys entry only when there is a certificate to retire", () => {
    const script = buildStoreRemoveScript({ retire: [], release: [], managed: [] });
    expect(script.match(/Get-AllSslEntries/g)).toHaveLength(2);
    expect(script).toContain("if (@($retire | Where-Object { $_ }).Count -gt 0) { $inUse = Get-AllSslEntries }");
  });

  test("create and update refuse an id that isn't a UUID and more than 100 certificates", () => {
    const id = "3f0c1b5e-6d1a-4a53-9a55-0d4f6f1f2a10";
    const base = {
      name: "sync",
      destinationConfig: { store: "My" },
      syncOptions: { certificateNameSchema: "{{commonName}}" }
    };
    expect(CreateWindowsCertificateStorePkiSyncSchema.safeParse({ ...base, connectionId: id }).success).toBe(true);
    expect(CreateWindowsCertificateStorePkiSyncSchema.safeParse({ ...base, connectionId: "not-a-uuid" }).success).toBe(
      false
    );
    expect(
      CreateWindowsCertificateStorePkiSyncSchema.safeParse({ ...base, connectionId: id, subscriberId: "x" }).success
    ).toBe(false);
    expect(
      CreateWindowsCertificateStorePkiSyncSchema.safeParse({
        ...base,
        connectionId: id,
        certificateIds: Array(101).fill(id)
      }).success
    ).toBe(false);
    expect(UpdateWindowsCertificateStorePkiSyncSchema.safeParse({ connectionId: "not-a-uuid" }).success).toBe(false);
  });

  test("the removal script carries the certificates to retire and the bindings to release", () => {
    const script = buildStoreRemoveScript({
      retire: [{ thumbprint: "AB".repeat(20), store: "WebHosting" }],
      release: [{ ...binding, hostname: "", created: true }],
      managed: ["AB".repeat(20)]
    });
    expect(script).toContain('"store":"WebHosting"');
    expect(script).toContain('"created":true');
    expect(script).not.toContain("New-WebBinding");
    expect(script).not.toContain("${");
  });

  test("matches a binding's certificate by thumbprint and store", () => {
    const install = buildStoreInstallScript(installInput);
    expect(install).toContain("$previous.Thumb -eq $Thumb -and $previous.Store -eq $StoreName");
    expect(install).toContain("Set-SslCertificate $s.Key $s.Previous.Thumb $s.Previous.Store");
    expect(install).toContain("('certstorename=' + $CertStore)");
    const remove = buildStoreRemoveScript({ retire: [], release: [], managed: [] });
    expect(remove).toContain("$_.Thumb -eq $r.thumbprint -and $_.Store -eq $r.store");
  });

  test("parses the result line, including PowerShell 5.1's one-element arrays", () => {
    const stdout = [
      "noise",
      `${STORE_SYNC_RESULT_MARKER}{"thumbprint":"AA","imported":true,"createdBindings":0,"deleted":[1,2],"stillBound":[],"released":3}`,
      ""
    ].join("\n");
    expect(parseStoreSyncResult(stdout)).toEqual({
      thumbprint: "AA",
      imported: true,
      createdBindings: [0],
      unboundBindings: [],
      deleted: [1, 2],
      stillBound: [],
      undeletable: [],
      released: [3],
      grantedKeyAccess: []
    });
    expect(parseStoreSyncResult("no marker")).toBeUndefined();
    expect(
      parseStoreSyncResult(`${STORE_SYNC_RESULT_MARKER}{"grantedKeyAccess":"CORP\\\\svc-web"}`)?.grantedKeyAccess
    ).toEqual(["CORP\\svc-web"]);
  });

  test("parses certificates Windows could not delete, as one object or a list", () => {
    const one = parseStoreSyncResult(
      `${STORE_SYNC_RESULT_MARKER}{"deleted":[],"stillBound":[],"undeletable":{"index":1,"reason":"Access is denied."}}`
    );
    expect(one?.undeletable).toEqual([{ index: 1, reason: "Access is denied." }]);
    const many = parseStoreSyncResult(
      `${STORE_SYNC_RESULT_MARKER}{"undeletable":[{"index":0,"reason":"a"},{"index":2,"reason":"b"}]}`
    );
    expect(many?.undeletable.map((item) => item.index)).toEqual([0, 2]);
  });

  test("reuses a store copy only when its private key opens, and deletes certificates one at a time", () => {
    const install = buildStoreInstallScript(installInput);
    expect(install).toContain("GetRSAPrivateKey($found[0])");
    expect(install).toContain("$store.Remove($found[0])");
    const remove = buildStoreRemoveScript({ retire: [], release: [], managed: [] });
    expect(remove).toContain("Remove-Item -LiteralPath $path -DeleteKey -ErrorAction Stop");
    expect(remove).toContain("$Result.undeletable += @{ index = $i; reason = $_.Exception.Message }");
  });
});

describe("Windows Server IIS destination record", () => {
  const oldThumb = "3FDF9E2500000000000000000000000000000000";
  const newThumb = "F755CA2800000000000000000000000000000000";
  const cleanup = (overrides: Partial<Parameters<typeof planInstalledCleanup>[0]>) =>
    planInstalledCleanup({
      installed: [],
      current: [],
      mapCertificateIds: new Set(),
      linkedActiveCertificateIds: new Set(),
      renewedCertificateIds: new Set(),
      canRemoveCertificates: false,
      ...overrides
    });

  test("reads only the record, so a certificate row never brings back what the record dropped", () => {
    expect(readDestinationState(null)).toEqual({ installed: [], bindings: [], keyAccess: [] });
    const record = { installed: [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }], bindings: [] };
    expect(readDestinationState(record)).toEqual({ ...record, keyAccess: [] });
  });

  test("deletes the copy left in the old store after a store change", () => {
    const { retire, keep } = cleanup({
      installed: [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }],
      current: [{ thumbprint: oldThumb, store: "WebHosting", certificateId: "c1" }],
      mapCertificateIds: new Set(["c1"])
    });
    expect(retire).toEqual([{ thumbprint: oldThumb, store: "My", certificateId: "c1" }]);
    expect(keep).toEqual([]);
  });

  test("deletes a renewed certificate even when the sync may not remove certificates", () => {
    const { retire } = cleanup({
      installed: [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }],
      current: [{ thumbprint: newThumb, store: "My", certificateId: "c2" }],
      mapCertificateIds: new Set(["c2"]),
      renewedCertificateIds: new Set(["c1"])
    });
    expect(retire.map((entry) => entry.thumbprint)).toEqual([oldThumb]);
  });

  test("deletes a certificate that left the sync only when the sync may remove certificates", () => {
    const installed = [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }];
    const current = [{ thumbprint: newThumb, store: "My", certificateId: "c2" }];
    expect(cleanup({ installed, current, canRemoveCertificates: false }).keep).toEqual(installed);
    expect(cleanup({ installed, current, canRemoveCertificates: true }).retire).toEqual(installed);
  });

  test("deletes a copy removed from the sync even when the sync may not remove certificates", () => {
    const installed = [{ thumbprint: oldThumb, store: "My", certificateId: "c1", removalRequested: true }];
    const current = [{ thumbprint: newThumb, store: "My", certificateId: "c2" }];
    expect(cleanup({ installed, current, canRemoveCertificates: false }).retire).toEqual(installed);
  });

  test("keeps a removed copy whose certificate was linked to the sync again", () => {
    const installed = [{ thumbprint: oldThumb, store: "My", certificateId: "c1", removalRequested: true }];
    expect(cleanup({ installed, linkedActiveCertificateIds: new Set(["c1"]) }).keep).toEqual(installed);
  });

  test("keeps a certificate still in the sync that this run did not install", () => {
    const installed = [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }];
    expect(cleanup({ installed, mapCertificateIds: new Set(["c1"]), canRemoveCertificates: true }).keep).toEqual(
      installed
    );
    expect(
      cleanup({ installed, linkedActiveCertificateIds: new Set(["c1"]), canRemoveCertificates: true }).keep
    ).toEqual(installed);
  });

  test("releases a binding taken out of the settings, unless it shares its HTTP.sys entry with one still there", () => {
    const recorded = [
      { siteName: "pki413-demo", ipAddress: "172.31.34.22", port: 9445, hostname: "", sni: false, created: true },
      {
        siteName: "Default Web Site",
        ipAddress: "*",
        port: 9443,
        hostname: "a.example.com",
        sni: false,
        created: false
      }
    ];
    const configured = [{ siteName: "Default Web Site", ipAddress: "*", port: 9443, hostname: "", sni: false }];
    const { release, held } = planBindingRelease(recorded, configured);
    expect(release).toEqual([recorded[0]]);
    expect(held).toEqual([recorded[1]]);
  });

  test("holds a binding with SNI that shares its host name and port with one still in the settings", () => {
    const recorded = [
      { siteName: "shop", ipAddress: "10.0.0.5", port: 443, hostname: "shop.example.com", sni: true, created: true }
    ];
    const configured = [{ siteName: "shop", ipAddress: "*", port: 443, hostname: "shop.example.com", sni: true }];
    expect(planBindingRelease(recorded, configured)).toEqual({ release: [], held: recorded });
  });

  test("matches a recorded binding to the settings without regard to case", () => {
    const recorded = [
      {
        siteName: "Default Web Site",
        ipAddress: "*",
        port: 443,
        hostname: "Shop.Example.com",
        sni: true,
        created: true
      }
    ];
    const configured = [
      { siteName: "default web site", ipAddress: "*", port: 443, hostname: "shop.example.com", sni: true }
    ];
    expect(planBindingRelease(recorded, configured).release).toEqual([]);
  });

  test("records a binding once a certificate was put on it, and remembers that the sync created it", () => {
    const configured = [
      { siteName: "Default Web Site", ipAddress: "*", port: 443, hostname: "", sni: false },
      { siteName: "Default Web Site", ipAddress: "*", port: 8443, hostname: "", sni: false }
    ];
    const recorded = [{ ...configured[0], created: true }];
    expect(
      recordConfiguredBindings({
        recorded,
        configured,
        applied: false,
        createdIndexes: new Set(),
        unboundIndexes: new Set()
      })
    ).toEqual(recorded);
    expect(
      recordConfiguredBindings({
        recorded,
        configured,
        applied: true,
        createdIndexes: new Set([1]),
        unboundIndexes: new Set()
      })
    ).toEqual([
      { ...configured[0], created: true },
      { ...configured[1], created: true }
    ]);
  });
});

describe("Windows Server IIS renewal reach", () => {
  const a1 = "A1".repeat(20);
  const a2 = "A2".repeat(20);
  const b1 = "B1".repeat(20);
  const installed = [
    { thumbprint: a1, store: "My", certificateId: "a-old" },
    { thumbprint: a2, store: "WebHosting", certificateId: "a-new" },
    { thumbprint: b1, store: "My", certificateId: "b" }
  ];

  test("a renewal replaces what the renewed certificate's row held and earlier copies of itself", () => {
    expect(
      replacedThumbprints({
        certificateId: "a-new",
        installed,
        records: [{ certificateId: "a-new", externalIdentifier: a1.toLowerCase() }],
        holdsOneCertificate: false
      })
    ).toEqual([a2, a1]);
  });

  test("leaves the other certificates of a store-only sync alone", () => {
    expect(replacedThumbprints({ certificateId: "b", installed, records: [], holdsOneCertificate: false })).toEqual([
      b1
    ]);
  });

  test("a sync holding one certificate replaces everything it installed", () => {
    expect(
      replacedThumbprints({ certificateId: "c", installed, records: [], holdsOneCertificate: true }).sort()
    ).toEqual([a1, a2, b1].sort());
  });

  test("moves every other IIS binding that serves a replaced certificate, and never another program's", () => {
    const script = buildStoreInstallScript({ ...installInput, replaces: [a1] });
    expect(script).toContain(`"replaces":["${a1}"]`);
    expect(script).toContain("$e.AppId -ne $IisAppId");
    expect(script).toContain("($Replaces -contains $e.Thumb)");
  });
});

describe("Windows Server IIS HTTP.sys settings", () => {
  const settingDefaults: [string, string, string][] = [
    ["Verify Client Certificate Revocation", "verifyclientcertrevocation", "Enabled"],
    ["Verify Revocation Using Cached Client Certificate Only", "verifyrevocationwithcachedclientcertonly", "Disabled"],
    ["Usage Check", "usagecheck", "Enabled"],
    ["Revocation Freshness Time", "revocationfreshnesstime", "0"],
    ["URL Retrieval Timeout", "urlretrievaltimeout", "0"],
    ["Ctl Identifier", "sslctlidentifier", "(null)"],
    ["Ctl Store Name", "sslctlstorename", "(null)"],
    ["DS Mapper Usage", "dsmapperusage", "Disabled"],
    ["Negotiate Client Certificate", "clientcertnegotiation", "Disabled"],
    ["Reject Connections", "reject", "Disabled"],
    ["Disable HTTP2", "disablehttp2", "Not Set"],
    ["Disable QUIC", "disablequic", "Not Set"],
    ["Disable TLS1.2", "disabletls12", "Not Set"],
    ["Disable TLS1.3", "disabletls13", "Not Set"],
    ["Disable OCSP Stapling", "disableocspstapling", "Not Set"],
    ["Enable Token Binding", "enabletokenbinding", "Not Set"],
    ["Log Extended Events", "logextendedevents", "Not Set"],
    ["Disable Legacy TLS Versions", "disablelegacytls", "Not Set"],
    ["Enable Session Ticket", "enablesessionticket", "Not Set"],
    ["Disable Session ID", "disablesessionid", "Not Set"]
  ];

  test("every certificate change on an HTTP.sys entry goes through Set-SslCertificate, so none resets its settings", () => {
    const script = buildStoreInstallScript({ ...installInput, replaces: ["A".repeat(40)] });
    const fn = script.slice(
      script.indexOf("function Set-SslCertificate("),
      script.indexOf("function Get-AllSslEntries")
    );
    expect(fn).toContain("Invoke-Netsh (@('http', $verb, 'sslcert', $Key,");
    const outside = script.replace(fn, "");
    expect(outside).not.toMatch(/'http', '?\$?(add|update|verb)'?, 'sslcert'/);
    expect(outside).toContain("$r = Set-SslCertificate $sslKey $Thumb $StoreName $previous");
    expect(outside).toContain("$r = Set-SslCertificate $e.Key $Thumb $StoreName $e");
    expect(outside).toContain("$r = Set-SslCertificate $s.Key $s.Previous.Thumb $s.Previous.Store $s.Previous");
  });

  test("maps every setting netsh can set to its parameter and the value netsh gives it by default", () => {
    const script = buildStoreInstallScript(installInput);
    settingDefaults.forEach(([label, parameter, value]) => {
      expect(script).toContain(`'${label}' = '${parameter}', '${value}'`);
    });
    expect(script).toContain("if (-not $p -or $v -eq $p[1]) { continue }");
  });

  test("reads an entry's settings up to its extended properties", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toContain("if ($line -match '^\\s*Extended Propert') { break }");
    expect(script).toContain("Settings = $settings }");
  });
});

describe("Windows Server IIS sync around a run", () => {
  test("keeps its locks alive for the whole run without queueing its removals per host", () => {
    expect(doesPkiSyncRunKeepLocksAlive(PkiSync.WindowsCertificateStore)).toBe(true);
    expect(isPkiSyncSerialisedPerConnection(PkiSync.WindowsCertificateStore)).toBe(false);
    expect(doesPkiSyncRunKeepLocksAlive(PkiSync.WindowsServer)).toBe(false);
  });

  test("a rollback checks each binding it restores and names the ones it could not", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toContain(
      "if ($r.Code -ne 0 -or -not $r.After -or $r.After.Thumb -ne $s.Previous.Thumb) { $restored = $false }"
    );
    expect(script).toContain("Not everything could be put back the way it was. Check in IIS Manager: ");
    expect(script.indexOf("if ($notRestored.Count -gt 0)")).toBeLessThan(
      script.indexOf("Every binding was put back the way it was.")
    );
  });
});

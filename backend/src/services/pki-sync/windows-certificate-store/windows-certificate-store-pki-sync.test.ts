import nodeCrypto from "node:crypto";

import * as x509 from "@peculiar/x509";

import { PkiSync } from "../pki-sync-enums";
import {
  assertPkiSyncCanHoldCertificateCount,
  doesPkiSyncRunKeepLocksAlive,
  getPkiSyncCertificateCap,
  getPkiSyncProviderCapabilities,
  getPkiSyncUnlinkAssertion,
  isPkiSyncSerialisedPerConnection,
  resolvePkiSyncOptionsUpdate
} from "../pki-sync-fns";
import { buildHostCommandContext, HostCommandKind } from "../pki-sync-host-command-fns";
import {
  WINDOWS_CERTIFICATE_STORE_MAX_BINDINGS,
  WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES,
  WINDOWS_RUN_COMMAND_MAX_CHARS,
  WINDOWS_STORE_COMMAND_TIMEOUT_MS,
  WINDOWS_STORE_PUT_BACK_BINDING_SECONDS,
  WINDOWS_STORE_PUT_BACK_ENTRY_SECONDS
} from "./windows-certificate-store-pki-sync-constants";
import { sealedPfxPlaceholder } from "./windows-certificate-store-pki-sync-envelope";
import {
  intermediateCertificates,
  keptForFailedInstall,
  mergeOverlappingRecord,
  planInstalledCleanup,
  readDestinationState,
  stillBoundMessage
} from "./windows-certificate-store-pki-sync-fns";
import {
  CreateWindowsCertificateStorePkiSyncSchema,
  UpdateWindowsCertificateStorePkiSyncSchema,
  WindowsCertificateStorePkiSyncOptionsSchema
} from "./windows-certificate-store-pki-sync-schemas";
import {
  buildStoreInstallScript,
  buildStoreKeyScript,
  buildStoreRemoveScript,
  parseStoreKeyResult,
  parseStoreSyncResult,
  planStoreRemoveCommands,
  STORE_SYNC_RESULT_MARKER
} from "./windows-certificate-store-pki-sync-script";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const options = (overrides: Record<string, unknown>) =>
  WindowsCertificateStorePkiSyncOptionsSchema.safeParse({ certificateNameSchema: "{{commonName}}", ...overrides });

const binding = { siteName: "Default Web Site", ipAddress: "*", port: 443, sni: false };

// A script with every PowerShell function definition cut out, by matching braces.
const outsideFunctions = (script: string) => {
  let rest = script;
  for (let start = rest.indexOf("function "); start > -1; start = rest.indexOf("function ")) {
    let depth = 0;
    let end = rest.indexOf("{", start);
    do {
      if (rest[end] === "{") depth += 1;
      if (rest[end] === "}") depth -= 1;
      end += 1;
    } while (depth > 0 && end < rest.length);
    rest = rest.slice(0, start) + rest.slice(end);
  }
  return rest;
};

const installInput = {
  pfx: sealedPfxPlaceholder(2634),
  keyName: "infisical-pki-sync-sync-0123",
  thumbprint: "7DC4FCD18CA76BAECC8C65B21DC597BEFE426941",
  store: "My",
  friendlyName: "o'neil.example.com",
  rename: false,
  allowExport: false,
  accounts: ["CORP\\svc-web"],
  bindings: [{ ...binding, hostname: "" }],
  chain: [] as string[]
};

describe("Windows Server Certificate Store options", () => {
  test("removes certificates from the store unless told not to", () => {
    expect(options({}).data?.canRemoveCertificates).toBe(true);
    expect(options({ canRemoveCertificates: false }).data?.canRemoveCertificates).toBe(false);
  });

  test("accepts a sync with no bindings", () => {
    expect(options({}).success).toBe(true);
  });

  test("defaults a binding to every address on port 443", () => {
    const parsed = options({ iisBindings: [{ siteName: "Default Web Site" }] });
    expect(parsed.success && parsed.data.iisBindings?.[0]).toMatchObject({ ipAddress: "*", port: 443, sni: false });
  });

  test("requires a hostname when SNI is on", () => {
    const parsed = options({ iisBindings: [{ ...binding, sni: true }] });
    expect(parsed.success).toBe(false);
    expect(parsed.success ? [] : parsed.error.issues.map((issue) => [issue.path.join("."), issue.message])).toEqual([
      ["iisBindings.0.hostname", "SNI requires a hostname"]
    ]);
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
    expect(options({ postSyncCommand: "Set-RdpCertificate {{thumbprint}}" }).success).toBe(true);
    expect(options({ healthCheckCommand: "Test-Path Cert:\\LocalMachine\\My\\{{thumbprint}}" }).success).toBe(true);
    expect(options({ postSyncCommand: "Get-Item {{certificatePath}}" }).success).toBe(false);
    expect(options({ healthCheckCommand: "Test-Path {{certificateDirectory}}" }).success).toBe(false);
  });

  test("rejects a key access account with shell characters", () => {
    expect(options({ privateKeyAccess: [{ identity: "CORP\\svc-web" }] }).success).toBe(true);
    expect(options({ privateKeyAccess: [{ identity: "a'; Remove-Item C:\\" }] }).success).toBe(false);
  });
});

describe("Windows Server Certificate Store certificate cap", () => {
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

  test("{{thumbprint}} names one certificate, as {{commonName}} does", () => {
    const named = { certificateNameSchema: "{{commonName}}", postSyncCommand: "Set-RdpCertificate {{thumbprint}}" };
    expect(() => assertPkiSyncCanHoldCertificateCount(PkiSync.WindowsCertificateStore, named, {}, 2)).toThrow(
      "This sync's post-sync command uses {{thumbprint}}."
    );
  });

  test("a store-only sync holds any number", () => {
    expect(getPkiSyncCertificateCap(PkiSync.WindowsCertificateStore, withoutBindings, {})).toBeUndefined();
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.WindowsCertificateStore, withoutBindings, {}, 5)
    ).not.toThrow();
  });
});

describe("Windows Server Certificate Store scripts", () => {
  test("never unbinds, puts back, revokes or renames, except putting back a failed switch in the same run", () => {
    const install = buildStoreInstallScript(installInput);
    const start = install.indexOf("$failure = $_.Exception.Message");
    const end = install.indexOf("Every binding was put back the way it was.");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const putBack = install.slice(start, end);
    expect(putBack).toContain("Remove-WebBinding");
    expect(putBack).toContain("$r = Remove-SslEntry $s.Key");
    expect(putBack).toMatch(/Set-SslCertificate \S+ \$s\.Previous\.Thumb/);

    const outside = [
      install.slice(0, start) + install.slice(end),
      buildStoreKeyScript({ keyName: "infisical-pki-sync-1", thumbprint: "A".repeat(40), store: "My" }),
      buildStoreRemoveScript({ retire: [{ thumbprint: "A".repeat(40), store: "My" }], server: "guid|web-01" })
    ].join("\n");
    const forbidden: [string, RegExp][] = [
      ["unbind", /Remove-WebBinding|Clear-WebConfiguration|IIS:\\SslBindings|Remove-SslEntry \$/i],
      ["restore", /Set-SslCertificate \S+ \$\w+\.Previous|Set-SslCertificate \S+ \$(?!Thumb\b)\w+ /],
      ["revoke", /RemoveAccessRule|PurgeAccessRules|SetAccessRuleProtection|icacls[^\n]*\/remove/i],
      ["rename", /\$(?!cert\b)\w+(\[\d+\])?\.FriendlyName\s*=/]
    ];
    expect(forbidden.filter(([, pattern]) => pattern.test(outside)).map(([name]) => name)).toEqual([]);
    // HTTP.sys deletes an entry only in Remove-SslEntry.
    const deletes = [...install.matchAll(/\$HxApi::Delete\(/g)].map((match) => match.index ?? 0);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toBeGreaterThan(install.indexOf("function Remove-SslEntry("));
    expect(deletes[0]).toBeLessThan(install.indexOf("function Get-HttpsBindingsByEntry"));
  });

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
      pfx: sealedPfxPlaceholder(4298),
      bindings: Array.from({ length: 50 }, (_, i) => ({ ...binding, hostname: `site${i}.example.com`, sni: true }))
    });
    expect(script.length).toBeLessThan(WINDOWS_RUN_COMMAND_MAX_CHARS);
  });

  test("bounds every wait in the verify step, so the rollback runs inside the command's 90-second budget", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toContain(".Wait(3000)");
    expect(script).toContain("$stream.ReadTimeout = 3000");
    expect(script).toContain("$stream.WriteTimeout = 3000");
    // The deadline is counted from the start of the script, and checked before every switch and every check, with
    // the put-back of what was switched so far counted against it.
    expect(script).toContain("$RunClock = [Diagnostics.Stopwatch]::StartNew()");
    expect(script).toContain("$Deadline = 60");
    expect(script.indexOf("$RunClock = [Diagnostics.Stopwatch]::StartNew()")).toBeLessThan(
      script.indexOf("$Bindings = @(")
    );
    expect(
      script.split("if ($RunClock.Elapsed.TotalSeconds + $PutBackSeconds -ge $Deadline) { throw $OutOfTime }").length -
        1
    ).toBe(2);
    expect(script).toContain("$created = $true\n$PutBackSeconds += 0.4\n");
    expect(script).toContain("if (-not $same) { $PutBackSeconds += 0.25 }\nif ($RunClock.Elapsed.TotalSeconds");
    expect(script).toContain("{ throw $OutOfTime }\nif ($same) { continue }");
    expect(script).not.toContain("$tcp.Connect(");
  });

  test("reads the listening ports once, before the checks it makes for each binding", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script.split("Get-NetTCPConnection").length - 1).toBe(1);
    expect(script.indexOf("Get-NetTCPConnection")).toBeLessThan(script.indexOf("foreach ($b in $Bindings) {"));
  });

  // Seconds each step took on a Windows Server 2025 server with two vCPUs. `idle` is the slowest of six runs that
  // created 50 bindings on an idle server, per binding. `busy` is the slowest a step took with both vCPUs held by
  // other processes: Get-WebBinding and an entry read, New-WebBinding, an HTTP Server API update, and an entry's
  // put-back. A created binding's put-back is that run's average: 26 took 18.6 s, the slowest 5.2 s. Its command
  // spent at least 10.8 s outside the script's clock, and a check is bounded at 6.5 s (0.5 s pause, 3 s connect, 3 s
  // read).
  const idle = { beforeSwitching: 10.94, beforeCheck: 0.184, switchEntry: 0.034, check: 0.03 };
  const busy = {
    startup: 10.8,
    report: 1,
    switchEntry: 0.511,
    beforeCheck: 1.121,
    newBinding: 0.993,
    check: 6.5,
    putBackEntry: 0.085,
    putBackBinding: 0.715
  };

  const readDeadline = (script: string) => {
    const deadline = Number(/\$Deadline = (\d+)/.exec(script)?.[1]);
    const conditions = [...script.matchAll(/if \(([^\n]+?)\) \{ throw \$OutOfTime \}/g)].map((match) => match[1]);
    expect(new Set(conditions).size).toBe(1);
    const [elapsedTerms, bound] = conditions[0].split(" -ge ");
    expect(bound).toBe("$Deadline");
    const terms = elapsedTerms.split(" + ");
    terms.forEach((term) => expect(["$RunClock.Elapsed.TotalSeconds", "$PutBackSeconds"]).toContain(term));
    const stops = (elapsed: number, putBack: number) =>
      terms.reduce((sum, term) => sum + (term === "$PutBackSeconds" ? putBack : elapsed), 0) >= deadline;
    return { deadline, stops };
  };

  test("an idle server creates, switches and checks as many bindings as the settings accept before the deadline", () => {
    const { stops } = readDeadline(buildStoreInstallScript(installInput));
    const allowance = WINDOWS_STORE_PUT_BACK_ENTRY_SECONDS + WINDOWS_STORE_PUT_BACK_BINDING_SECONDS;
    let elapsed = idle.beforeSwitching;
    let putBack = 0;
    const stopped: string[] = [];
    for (let i = 1; i <= WINDOWS_CERTIFICATE_STORE_MAX_BINDINGS; i += 1) {
      elapsed += idle.beforeCheck;
      putBack += allowance;
      if (stops(elapsed, putBack)) stopped.push(`switch ${i} at ${elapsed.toFixed(1)} s`);
      elapsed += idle.switchEntry;
    }
    for (let i = 1; i <= WINDOWS_CERTIFICATE_STORE_MAX_BINDINGS; i += 1) {
      if (stops(elapsed, putBack)) stopped.push(`check ${i} at ${elapsed.toFixed(1)} s`);
      elapsed += idle.check;
    }
    expect(stopped).toEqual([]);
  });

  test("stops switching and checking while putting back every binding it switched still ends inside the command's budget", () => {
    const limit = WINDOWS_STORE_COMMAND_TIMEOUT_MS / 1000;
    const { deadline, stops } = readDeadline(buildStoreInstallScript(installInput));

    // The latest the put-back can end when the run fails after any step. At speed 1 every step takes its slowest
    // time. At speed 0 every step is instant except those since the last check that passed, which take their
    // slowest: a fast server whose put-back is still slow.
    const latestPutBackEnd = (count: number, created: boolean, speed: number, start: number) => {
      const perBinding = busy.putBackEntry + (created ? busy.putBackBinding : 0);
      const allowance = WINDOWS_STORE_PUT_BACK_ENTRY_SECONDS + (created ? WINDOWS_STORE_PUT_BACK_BINDING_SECONDS : 0);
      const steps = [
        ...Array.from({ length: count }, () => ({
          before: busy.beforeCheck + (created ? busy.newBinding : 0),
          switches: 1,
          after: busy.switchEntry
        })),
        ...Array.from({ length: count * 6 }, () => ({ before: 0, switches: 0, after: busy.check }))
      ];
      let elapsed = start;
      let sinceCheck = 0;
      let switched = 0;
      let end = 0;
      for (const { before, switches, after } of steps) {
        elapsed += speed * before;
        sinceCheck += (1 - speed) * before;
        switched += switches;
        if (stops(elapsed + sinceCheck, switched * allowance)) break;
        sinceCheck = (1 - speed) * after;
        elapsed += speed * after;
        end = Math.max(end, busy.startup + elapsed + sinceCheck + switched * perBinding + busy.report);
      }
      return Math.max(end, busy.startup + elapsed + sinceCheck + switched * perBinding + busy.report);
    };
    const cases = Array.from({ length: WINDOWS_CERTIFICATE_STORE_MAX_BINDINGS }, (_, i) => i + 1).flatMap((count) =>
      [false, true].flatMap((created) =>
        [0, 1].flatMap((speed) =>
          Array.from({ length: deadline + 1 }, (_, start) => ({
            end: latestPutBackEnd(count, created, speed, start),
            at: `${count} bindings, created ${created}, speed ${speed}, switching from ${start} s`
          }))
        )
      )
    );
    const worst = cases.reduce((a, b) => (b.end > a.end ? b : a));
    expect(worst.end, worst.at).toBeLessThanOrEqual(limit);
  });

  test("the put-back allowance alone never stops a run with as many existing bindings as the settings accept", () => {
    const { deadline } = readDeadline(buildStoreInstallScript(installInput));
    expect(WINDOWS_STORE_PUT_BACK_ENTRY_SECONDS).toBeGreaterThanOrEqual(2 * busy.putBackEntry);
    expect(WINDOWS_CERTIFICATE_STORE_MAX_BINDINGS * WINDOWS_STORE_PUT_BACK_ENTRY_SECONDS).toBeLessThanOrEqual(
      deadline / 4
    );
  });

  test("the key command reads the build before its input, and creates a key only on Windows Server 2016 or later", () => {
    const script = buildStoreKeyScript({
      keyName: "infisical-pki-sync-sync-0123",
      thumbprint: "A".repeat(40),
      store: "My"
    });
    const order = [
      "$Build = [int][Microsoft.Win32.Registry]::GetValue(",
      `if ($Build -lt 14393) { Write-Output ('${STORE_SYNC_RESULT_MARKER}{"build":' + $Build + '}') } else {`,
      "$In = ConvertFrom-Json",
      "[Security.Cryptography.CngKey]::Create('RSA', $In.keyName, $p)"
    ].map((step) => script.indexOf(step));
    order.forEach((index) => expect(index).toBeGreaterThan(-1));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(script).toContain("$p.KeyCreationOptions = 'MachineKey, OverwriteExistingKey'");
    expect(script).toContain("$p.ExportPolicy = 'None'");
    expect(script).toContain("[BitConverter]::GetBytes(3072)");
    expect(script).toContain(".ExportParameters($false)");
    // The Gateway reports a script that returns or exits early as failed, and drops what it wrote. A return inside a
    // function ends only that function.
    expect(outsideFunctions(script)).not.toMatch(/\breturn\b|\bexit\b/i);
    expect(script.endsWith("\n}")).toBe(true);
  });

  test("reads the key command's result, with or without a key", () => {
    const line = (value: unknown) => `noise\r\n${STORE_SYNC_RESULT_MARKER}${JSON.stringify(value)}\r\n`;
    expect(parseStoreKeyResult(line({ build: 26100, modulus: "AQAB", exponent: "AQAB" }))).toEqual({
      build: 26100,
      publicKey: { modulus: "AQAB", exponent: "AQAB" }
    });
    expect(parseStoreKeyResult(line({ build: 9600 }))).toEqual({ build: 9600 });
    expect(parseStoreKeyResult(line({ modulus: "AQAB" }))).toBeUndefined();
    expect(parseStoreKeyResult(`${STORE_SYNC_RESULT_MARKER}{`)).toBeUndefined();
    expect(parseStoreKeyResult("nothing")).toBeUndefined();
  });

  test("the install deletes the server's key once it has unwrapped the keys, and checks and opens the .pfx before anything changes", () => {
    const install = buildStoreInstallScript(installInput);
    const order = [
      "$ck = [Security.Cryptography.CngKey]::Open($In.keyName, 'Microsoft Software Key Storage Provider', 'MachineKey')",
      "[Security.Cryptography.RSAEncryptionPadding]::OaepSHA256) }",
      "finally { $ck.Delete() }",
      "[Security.Cryptography.HMACSHA256]::new([byte[]]$Keys[32..63]).ComputeHash($data)) -ne $In.pfx.mac) { throw 'it changed on its way' }",
      "$Pfx = [Security.Cryptography.Aes]::Create().CreateDecryptor([byte[]]$Keys[0..31], [byte[]]$data[0..15]).TransformFinalBlock($data, 16, $data.Length - 16)",
      "$PfxPassword = [Convert]::ToBase64String($Keys, 64, $Keys.Length - 64)",
      "} catch { throw ('The server could not open the certificate file Infisical sealed for it: '",
      "if ($Bindings.Count -gt 0) {",
      "$store.Open('ReadWrite')",
      "if ($found.Count -gt 0) { $name = $found[0].FriendlyName; $store.Remove($found[0]) }",
      "$cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($Pfx, $PfxPassword, [Security.Cryptography.X509Certificates.X509KeyStorageFlags]$flags)"
    ].map((step) => install.indexOf(step));
    order.forEach((index) => expect(index).toBeGreaterThan(-1));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  // Module logging (event 4103) records every parameter a cmdlet is given, and transcription what a script prints.
  test("what opens the .pfx reaches only .NET methods: no cmdlet, pipeline, file or output", () => {
    const install = buildStoreInstallScript(installInput);
    const secretLines = install.split("\n").filter((line) => /\$(keys|pfx|pfxpassword|data|ck)\b/i.test(line));
    expect(secretLines).toHaveLength(8);
    secretLines.forEach((line) => {
      expect(line, line).not.toMatch(/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/);
      expect(line, line).not.toMatch(/\|(?!\|)/);
      expect(line, line).not.toMatch(/>\s*\$?[\w\\:]/);
      expect(line, line).not.toMatch(/\$Result|\$env:/i);
    });
    // Set nowhere else, so nothing else can hand them on.
    expect(install.match(/\$(keys|pfx|pfxpassword|data|ck)\s*=/gi)).toEqual([
      "$ck =",
      "$Keys =",
      "$data =",
      "$Pfx =",
      "$PfxPassword ="
    ]);
  });

  test("the preflight refuses a binding whose SNI mode in IIS differs from the sync's", () => {
    expect(buildStoreInstallScript(installInput)).toContain(
      "if ($wb -and ([bool](([int]$wb.sslFlags) -band 1)) -ne [bool]$b.sni) {"
    );
  });

  test("the preflight refuses to create a binding that any site already has, naming that site, before anything changes", () => {
    const install = buildStoreInstallScript(installInput);
    const check = install.indexOf(
      "$dup = Get-Website | Where-Object { @($_.bindings.Collection | Where-Object { $_.bindingInformation -eq (Get-BindingInfo $b) }).Count -gt 0 } | Select-Object -First 1"
    );
    expect(check).toBeGreaterThan(-1);
    expect(install.lastIndexOf("if (-not $wb) {", check)).toBeGreaterThan(
      install.indexOf("$wb = Get-WebBindingFor $b")
    );
    expect(check).toBeLessThan(install.indexOf("$store.Open('ReadWrite')"));
    expect(install).toContain(
      "if ($dup) { throw ('Site ''' + $dup.Name + ''' already has a binding on ' + (Get-BindingInfo $b)"
    );
  });

  test("another program listening on the port blocks the binding, whichever address it listens on", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toContain(
      "$Listen = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object OwningProcess -ne 4\n"
    );
    expect(script).toContain("$owner = @($Listen | Where-Object LocalPort -eq $b.port)[0]\n");
  });

  test("a copy already in the store keeps its name, even when its unusable key makes the install import it again", () => {
    const install = buildStoreInstallScript(installInput);
    const order = [
      "$name = $In.friendlyName",
      "if ($found.Count -gt 0) { $name = $found[0].FriendlyName; $store.Remove($found[0]) }",
      "$cert.FriendlyName = $name"
    ].map((step) => install.indexOf(step));
    order.forEach((index) => expect(index).toBeGreaterThan(-1));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(install.match(/\.FriendlyName = /g)).toHaveLength(1);
  });

  test("every listed account gets Read on the key of the copy installed, on every run", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toContain('"accounts":["CORP\\\\svc-web"]');
    expect(script).toContain(
      "$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'Read', 'Allow')))"
    );
    expect(script).toContain("Set-Acl -LiteralPath $keyFile.FullName -AclObject $acl");
  });

  test("the install script reports what it changed even when a later step fails", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toMatch(
      /try \{[\s\S]*\$RunClock = [\s\S]*\} finally \{\s*Write-Output \('INFISICAL_STORE_SYNC_RESULT='/
    );
  });

  test("an HTTP.sys read that fails stops the run instead of counting as no bindings", () => {
    const remove = buildStoreRemoveScript({ retire: [] });
    const read = remove.slice(remove.indexOf("function Get-HxRecord("), remove.indexOf("function Read-HxEntry("));
    // Only ERROR_FILE_NOT_FOUND (no such entry) and ERROR_NO_MORE_ITEMS (the end of the list) read as no entry.
    expect(read).toContain("if ($r -eq 2 -or $r -eq 259) { return }");
    expect(read).toContain("if ($r) { throw ('The HTTPS bindings could not be read from HTTP.sys: '");
    expect(read.match(/\breturn\b/g)).toHaveLength(1);
  });

  test("an entry without a certificate hash reads as an entry with no thumbprint, and every entry carries the fields the checks compare", () => {
    const remove = buildStoreRemoveScript({ retire: [] });
    const read = remove.slice(remove.indexOf("function Read-HxEntry("), remove.indexOf("function Get-AllSslEntries"));
    expect(read).not.toMatch(/\breturn\b/);
    expect(read).toContain("$n = $HxM::ReadInt32($o, $p)");
    expect(read).toContain("if ($n) { $HxM::Copy($HxM::ReadIntPtr($o, $p + 8), $h, 0, $n) }");
    ["Key = ", "Thumb = ", "Store = $store", "AppId = ", "Raw = $o"].forEach((field) => expect(read).toContain(field));
    expect(read).toContain("if (-not $store) { $store = 'My' }");
    expect(remove).toContain("foreach ($kind in 'ipport', 'hostnameport') {");
  });

  test("the preflight refuses a binding whose HTTP.sys entry holds no certificate, naming it, before anything changes", () => {
    const install = buildStoreInstallScript(installInput);
    const refusal = install.indexOf(
      "if ($bound -and -not $bound.Thumb) { throw ('Binding ' + $label + ' has an SSL certificate entry in HTTP.sys with no certificate. Choose another binding.') }"
    );
    expect(refusal).toBeGreaterThan(install.indexOf("$bound = Get-SslEntry (Get-SslKey $b)"));
    expect(refusal).toBeLessThan(install.indexOf("if ($bound -and $bound.AppId -ne $IisAppId) {"));
    expect(refusal).toBeLessThan(install.indexOf("$store.Open('ReadWrite')"));
  });

  test("the put-back changes or deletes only an HTTP.sys entry this run switched", () => {
    const install = buildStoreInstallScript(installInput);
    expect(install).toContain(
      "$entry = @{ Binding = $b; Key = $sslKey; Previous = $previous; Created = $created }\n[void]$swapped.Add($entry)"
    );
    const switched = install.indexOf("$entry.Switched = $true");
    expect(switched).toBeGreaterThan(install.indexOf("if ($r) { throw ('HTTP.sys did not accept the certificate"));
    expect(switched).toBeLessThan(install.indexOf("foreach ($b in $Bindings) {\n$served = $null"));
    const putBack = install.slice(
      install.indexOf("$failure = $_.Exception.Message"),
      install.indexOf("Every binding was put back the way it was.")
    );
    const gated = putBack.slice(
      putBack.indexOf("if ($s.Switched -and $s.Previous) {"),
      putBack.indexOf("if ($restored -and $s.Created)")
    );
    expect(gated).toMatch(/^if \(\$s\.Switched -and \$s\.Previous\) \{\n\$r = Set-SslCertificate \$s\.Key /);
    expect(gated).toContain("} elseif ($s.Switched) {\n$r = Remove-SslEntry $s.Key");
    expect(putBack.replace(gated, "")).not.toMatch(/Set-SslCertificate|Remove-SslEntry/);
  });

  test("the install script reads every HTTP.sys entry only to check the bindings", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script.match(/Get-AllSslEntries/g)).toHaveLength(2);
    expect(script).toContain("$known = @(@(Get-AllSslEntries | ForEach-Object { $_.Key }) + @($NewKeys))");
    expect(script.indexOf("$byEntry = Get-HttpsBindingsByEntry")).toBeGreaterThan(
      script.indexOf("if ($Bindings.Count -gt 0) {")
    );
  });

  test("the removal script reads every HTTP.sys entry only when there is a certificate to retire", () => {
    const script = buildStoreRemoveScript({ retire: [] });
    expect(script.match(/Get-AllSslEntries/g)).toHaveLength(3);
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

  test("the removal script carries the certificates to retire and changes no binding", () => {
    const script = buildStoreRemoveScript({ retire: [{ thumbprint: "AB".repeat(20), store: "WebHosting" }] });
    expect(script).toContain('"store":"WebHosting"');
    expect(script).not.toContain("New-WebBinding");
    expect(script).not.toContain("Remove-WebBinding");
    expect(script).not.toMatch(/'(add|update|delete)', 'sslcert'/);
    expect(script).not.toContain("${");
  });

  test("the removal script in check mode reports what still serves each copy and deletes nothing", () => {
    const retire = [{ thumbprint: "AB".repeat(20), store: "My" }];
    const check = buildStoreRemoveScript({ retire, check: true });
    expect(check).toContain('"check":true');
    expect(check.indexOf("if ($In.check) { continue }")).toBeGreaterThan(check.indexOf("$Result.stillBound +="));
    expect(check.indexOf("if ($In.check) { continue }")).toBeLessThan(check.indexOf("Remove-Item"));
    expect(buildStoreRemoveScript({ retire })).not.toContain('"check"');
    expect(
      planStoreRemoveCommands({ retire, check: true }).every(({ script }) => script.includes('"check":true'))
    ).toBe(true);
  });

  test("matches a binding's certificate by thumbprint and store", () => {
    const install = buildStoreInstallScript(installInput);
    expect(install).toContain("$previous.Thumb -eq $Thumb -and $previous.Store -eq $StoreName");
    expect(install).toContain("Set-SslCertificate $s.Key $s.Previous.Thumb $s.Previous.Store");
    expect(install).toContain("if ($Previous.Store -ne $CertStore) {");
    const remove = buildStoreRemoveScript({ retire: [] });
    expect(remove).toContain("$_.Thumb -eq $r.thumbprint -and $_.Store -eq $r.store");
  });

  test("parses the result line, including PowerShell 5.1's one-element arrays", () => {
    const stdout = ["noise", `${STORE_SYNC_RESULT_MARKER}{"imported":true,"deleted":1,"stillBound":[]}`, ""].join("\n");
    expect(parseStoreSyncResult(stdout)).toEqual({
      server: undefined,
      imported: true,
      deleted: [1],
      stillBound: [],
      undeletable: []
    });
    expect(parseStoreSyncResult("no marker")).toBeUndefined();
  });

  test("parses the server the script ran on, and each still-bound copy with the entry that serves it", () => {
    const result = parseStoreSyncResult(
      `${STORE_SYNC_RESULT_MARKER}{"server":"guid|web-01","stillBound":{"index":1,"entry":"ipport=0.0.0.0:443","appId":"{x}"}}`
    );
    expect(result?.server).toBe("guid|web-01");
    expect(result?.stillBound).toEqual([{ index: 1, entry: "ipport=0.0.0.0:443", appId: "{x}" }]);
    expect(parseStoreSyncResult(`${STORE_SYNC_RESULT_MARKER}{"server":""}`)?.server).toBeUndefined();
  });

  test("names the entry that still serves a copy and whether IIS set it", () => {
    expect(
      stillBoundMessage("AB", [
        { entry: "hostnameport=shop.example.com:443", appId: "{4dc3e181-e14b-4a21-b022-59fc669b0914}" }
      ])
    ).toBe(
      "Certificate AB was left in the store because the SSL certificate entry for shop.example.com:443, which IIS set, still serves it. The sync tries again on every run and deletes it once nothing serves it."
    );
    expect(
      stillBoundMessage("AB", [{ entry: "ipport=0.0.0.0:3389", appId: "{b8f4a9c1-0000-0000-0000-000000000000}" }])
    ).toContain("which another program set (application ID {b8f4a9c1-0000-0000-0000-000000000000})");
  });

  test("the removal script reports every entry that still serves a copy", () => {
    const remove = buildStoreRemoveScript({ retire: [] });
    expect(remove).toContain(
      "foreach ($e in $bound) { $Result.stillBound += @{ index = $i; entry = $e.Key; appId = $e.AppId; uses = @($servedNow[$e.Key] | ForEach-Object { Get-Label $_ }) } }"
    );
  });

  test("an install stops before any change when switching an entry would switch an IIS binding outside the settings", () => {
    const install = buildStoreInstallScript(installInput);
    const check = install.indexOf("$byEntry = Get-HttpsBindingsByEntry $Bindings $own");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(install.indexOf("$store.Open('ReadWrite')"));
    expect(install).toContain("if ($e -and $e.Thumb -eq $Thumb) { continue }");
    expect(install).toContain(
      "which shares an SSL certificate entry with this sync''s bindings. Add it to the sync''s IIS bindings, or turn on SNI, then sync again."
    );
  });

  test("the key command and the removal script report the server they run on, and the removal script on another than the record's changes nothing it names", () => {
    const identity =
      "$Server = ((Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -ErrorAction SilentlyContinue).MachineGuid, $env:COMPUTERNAME -join '|').ToLower()";
    const install = buildStoreInstallScript(installInput);
    const key = buildStoreKeyScript({
      keyName: "infisical-pki-sync-sync",
      thumbprint: "A".repeat(40),
      store: "My"
    });
    const removal = buildStoreRemoveScript({ retire: [] });
    [key, removal].forEach((script) => expect(script.split(identity)).toHaveLength(2));
    expect(removal).toContain("$Result.server = $Server");
    // The key command tells the backend which server the install reaches, so the install needs no identity of its own.
    expect(install).not.toContain("$Server");
    expect(key).toContain(
      "server = $Server; present = (Test-Path -LiteralPath ('Cert:\\LocalMachine\\' + $In.store + '\\' + $In.thumbprint)) }"
    );
    expect(install).not.toContain('"server":');
    const remove = buildStoreRemoveScript({ retire: [], server: "guid|web-01" });
    expect(remove).toContain(`"server":"guid|web-01"`);
    expect(remove).toContain("if ($In.server -and $In.server -ne $Server) { $retire = @() }");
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
    expect(install).toContain("if (-not ($found.Count -gt 0 -and (Test-UsableKey $found[0]))) {");
    expect(install).toContain("$RsaKeys = [Security.Cryptography.X509Certificates.RSACertificateExtensions]");
    expect(install).toContain("try { $ok = [bool]$RsaKeys::GetRSAPrivateKey($c) }");
    expect(install).toContain(
      "$flags = 'MachineKeySet, PersistKeySet'\nif ($In.allowExport) { $flags += ', Exportable' }"
    );
    expect(install).toContain("$store.Remove($found[0])");
    const remove = buildStoreRemoveScript({ retire: [] });
    expect(remove).toContain("Remove-Item -LiteralPath $path -DeleteKey -ErrorAction Stop");
    expect(remove).toContain("$Result.undeletable += @{ index = $i; reason = $_.Exception.Message }");
  });
});

describe("Windows Server Certificate Store destination record", () => {
  const oldThumb = "3FDF9E2500000000000000000000000000000000";
  const newThumb = "F755CA2800000000000000000000000000000000";
  const cleanup = (overrides: Partial<Parameters<typeof planInstalledCleanup>[0]>) =>
    planInstalledCleanup({
      installed: [],
      current: [],
      mapCertificateIds: new Set(),
      linkedActiveCertificateIds: new Set(),
      canRemoveCertificates: false,
      ...overrides
    });

  test("reads only the record, so a certificate row never brings back what the record dropped", () => {
    expect(readDestinationState(null)).toEqual({ imported: [] });
    const record = { imported: [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }] };
    expect(readDestinationState(record)).toEqual(record);
  });

  test("deletes the copy left in the old store after a store change only when the sync may remove certificates", () => {
    const moved = {
      installed: [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }],
      current: [{ thumbprint: oldThumb, store: "WebHosting", certificateId: "c1" }],
      mapCertificateIds: new Set(["c1"])
    };
    expect(cleanup({ ...moved, canRemoveCertificates: true })).toEqual({
      retire: [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }],
      keep: []
    });
    expect(cleanup(moved).retire).toEqual([]);
  });

  test("keeps a renewed certificate's copy when the sync may not remove certificates", () => {
    const { retire, keep } = cleanup({
      installed: [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }],
      current: [{ thumbprint: newThumb, store: "My", certificateId: "c2" }],
      mapCertificateIds: new Set(["c2"])
    });
    expect(retire).toEqual([]);
    expect(keep.map((entry) => entry.thumbprint)).toEqual([oldThumb]);
  });

  test("deletes a certificate that left the sync only when the sync may remove certificates", () => {
    const installed = [{ thumbprint: oldThumb, store: "My", certificateId: "c1" }];
    const current = [{ thumbprint: newThumb, store: "My", certificateId: "c2" }];
    expect(cleanup({ installed, current, canRemoveCertificates: false }).keep).toEqual(installed);
    expect(cleanup({ installed, current, canRemoveCertificates: true }).retire).toEqual(installed);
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
});

describe("Windows Server Certificate Store copies a certificate that can't install would replace", () => {
  const a1 = "A1".repeat(20);
  const a2 = "A2".repeat(20);
  const b1 = "B1".repeat(20);
  const installed = [
    { thumbprint: a1, store: "My", certificateId: "a-old" },
    { thumbprint: a2, store: "WebHosting", certificateId: "a-new" },
    { thumbprint: b1, store: "My", certificateId: "b" }
  ];

  test("keeps what the certificate's row names and earlier copies of itself, not the other certificates' copies", () => {
    expect([
      ...keptForFailedInstall({
        certificateId: "a-new",
        installed,
        records: [{ certificateId: "a-new", externalIdentifier: a1.toLowerCase() }],
        hasBindings: false
      })
    ]).toEqual([a2, a1]);
    expect([...keptForFailedInstall({ certificateId: "c", installed, records: [], hasBindings: false })]).toEqual([]);
    expect([...keptForFailedInstall({ certificateId: undefined, installed, records: [], hasBindings: false })]).toEqual(
      []
    );
  });

  test("on a sync with bindings keeps every copy the sync recorded", () => {
    expect([...keptForFailedInstall({ certificateId: "c", installed, records: [], hasBindings: true })].sort()).toEqual(
      [a1, a2, b1].sort()
    );
  });
});

describe("Windows Server Certificate Store HTTP.sys settings", () => {
  const install = buildStoreInstallScript(installInput);
  const setFn = install.slice(
    install.indexOf("function Set-SslCertificate("),
    install.indexOf("function Remove-SslEntry(")
  );

  test("no script runs netsh or compiles code: HTTP.sys is reached through httpapi.dll, declared by reflection", () => {
    const scripts = [
      install,
      buildStoreKeyScript({ keyName: "infisical-pki-sync-1", thumbprint: "A".repeat(40), store: "My" }),
      buildStoreRemoveScript({ retire: [{ thumbprint: "A".repeat(40), store: "My" }], server: "guid|web-01" }),
      buildStoreRemoveScript({ retire: [{ thumbprint: "A".repeat(40), store: "My" }], check: true })
    ];
    scripts.forEach((script) => {
      expect(script).not.toMatch(/netsh|Add-Type|csc\.exe/i);
    });
    [install, scripts[2]].forEach((script) => {
      expect(script).toContain(
        ".DefinePInvokeMethod(($HxN -replace 'Http|ServiceConfiguration'), 'httpapi.dll', $HxN,"
      );
      [
        "HttpInitialize 3",
        "HttpQueryServiceConfiguration 8",
        "HttpSetServiceConfiguration 5",
        "HttpUpdateServiceConfiguration 5",
        "HttpDeleteServiceConfiguration 5"
      ].forEach((entry) => expect(script).toContain(`'${entry}'`));
      expect(script).toContain("if ([IntPtr]::Size -ne 8) { throw ");
    });
  });

  test("every certificate change on an HTTP.sys entry goes through Set-SslCertificate or Remove-SslEntry", () => {
    const fns = install.slice(
      install.indexOf("function Set-SslCertificate("),
      install.indexOf("function Get-HttpsBindingsByEntry")
    );
    expect(install.replace(fns, "")).not.toMatch(/\$HxApi::(Set|Update|Delete)\(/);
    expect(install).toContain("$r = Set-SslCertificate $sslKey $Thumb $StoreName $previous");
    expect(install).toContain("$r = Set-SslCertificate $s.Key $s.Previous.Thumb $s.Previous.Store $s.Previous");
  });

  test("an update writes back the record it read with only the certificate hash and store changed, then leaves it as read", () => {
    expect(setFn).toContain("$o = $Previous.Raw");
    // Every write to the record: the hash's length and pointer, and the store's pointer. The application ID is
    // written only into a new entry.
    expect([...setFn.matchAll(/\$HxM::Write\w+\(\$o, ([^,]+),/g)].map((match) => match[1])).toEqual([
      "$p + 32",
      "$p",
      "$p + 8"
    ]);
    expect(setFn).toContain("if ($Previous.Store -ne $CertStore) { $HxM::WriteIntPtr($o, $p + 32,");
    const appId = setFn.indexOf("$HxM::Copy(([Guid]$IisAppId).ToByteArray(), 0, [IntPtr]::Add($o, $p + 16), 16)");
    expect(appId).toBeGreaterThan(setFn.indexOf("if (-not $Previous) {"));
    expect(appId).toBeLessThan(setFn.indexOf("$was = New-Object byte[] $n"));
    // The record as read is copied before the first write and copied back after the update.
    expect(setFn.indexOf("$HxM::Copy($o, $was, 0, $n)")).toBeLessThan(setFn.indexOf("$HxM::Write"));
    expect(setFn.endsWith("$HxM::Copy($was, 0, $o, $n)\n$c\n}\n")).toBe(true);
    expect(setFn).toContain("$c = $HxApi::Update(0, $d[0], $o, $n, 0)");
  });

  test("a server whose HTTP Server API has no HttpUpdateServiceConfiguration is refused before anything changes", () => {
    const check = install.indexOf("try { [void]$HxM::Prelink($HxApi.GetMethod('Update')) }");
    expect(check).toBeGreaterThan(install.indexOf("if ($Bindings.Count -gt 0) {"));
    expect(check).toBeLessThan(install.indexOf("$store.Open('ReadWrite')"));
    expect(install).toContain(
      "catch { throw ('The HTTP Server API on ' + $env:COMPUTERNAME + ' is too old for this sync. Install the latest Windows updates on it, then sync again.') }"
    );
    // The entry is updated in place, never deleted and set again.
    expect(setFn).not.toMatch(/Delete|EntryPointNotFoundException|catch/);
    // The update returns its Win32 code, which the switch and the put-back check.
    expect(install).toContain("if ($r) { throw ('HTTP.sys did not accept the certificate for binding '");
    expect(install).toContain("if ($r -or (Get-SslEntry $s.Key).Thumb -ne $s.Previous.Thumb) { $restored = $false }");
  });

  test("no script sends a PowerShell comment, a blank line or padding", () => {
    const scripts = [
      install,
      buildStoreKeyScript({ keyName: "infisical-pki-sync-1", thumbprint: "A".repeat(40), store: "My" }),
      buildStoreRemoveScript({ retire: [{ thumbprint: "A".repeat(40), store: "My" }], server: "guid|web-01" })
    ];
    scripts.forEach((script) => {
      expect(script).not.toContain("#");
      script.split("\n").forEach((line) => expect(line, line).toMatch(/^\S(.*\S)?$/));
    });
  });
});

describe("Windows Server Certificate Store sync around a run", () => {
  test("keeps its locks alive for the whole run without queueing its removals per host", () => {
    expect(doesPkiSyncRunKeepLocksAlive(PkiSync.WindowsCertificateStore)).toBe(true);
    expect(isPkiSyncSerialisedPerConnection(PkiSync.WindowsCertificateStore)).toBe(false);
    expect(doesPkiSyncRunKeepLocksAlive(PkiSync.WindowsServer)).toBe(false);
  });

  test("a rollback checks each binding it restores and names the ones it could not", () => {
    const script = buildStoreInstallScript(installInput);
    expect(script).toContain("if ($r -or (Get-SslEntry $s.Key).Thumb -ne $s.Previous.Thumb) { $restored = $false }");
    expect(script).toContain("Not everything could be put back the way it was. Check in IIS Manager: ");
    expect(script.indexOf("if ($notRestored.Count -gt 0)")).toBeLessThan(
      script.indexOf("Every binding was put back the way it was.")
    );
  });
});

describe("Windows Server Certificate Store settings updates", () => {
  const stored = {
    canRemoveCertificates: false,
    allowPrivateKeyExport: true,
    certificateNameSchema: "{{commonName}}",
    iisBindings: [binding],
    privateKeyAccess: [{ identity: "CORP\\svc-shop" }]
  };

  test("an update that sends a few options keeps every other stored option", () => {
    const sent = UpdateWindowsCertificateStorePkiSyncSchema.parse({
      syncOptions: { canRemoveCertificates: true, certificateNameSchema: "{{commonName}}" }
    }).syncOptions as Record<string, unknown>;
    expect(sent).toEqual({ canRemoveCertificates: true, certificateNameSchema: "{{commonName}}" });

    expect(resolvePkiSyncOptionsUpdate(PkiSync.WindowsCertificateStore, stored, sent)).toEqual({
      ...stored,
      canRemoveCertificates: true
    });
  });

  test("an option left out is never reset by a default or by what the sync type can do", () => {
    const sent = UpdateWindowsCertificateStorePkiSyncSchema.parse({
      syncOptions: { certificateNameSchema: "x-{{commonName}}" }
    }).syncOptions as Record<string, unknown>;
    const saved: Record<string, unknown> = {
      ...getPkiSyncProviderCapabilities(PkiSync.WindowsCertificateStore),
      ...resolvePkiSyncOptionsUpdate(PkiSync.WindowsCertificateStore, stored, sent)
    };
    expect(saved.canRemoveCertificates).toBe(false);
    expect(saved.allowPrivateKeyExport).toBe(true);
    expect(saved.iisBindings).toEqual([binding]);
    expect(saved.privateKeyAccess).toEqual(stored.privateKeyAccess);
  });

  test("an update that leaves Remove certificates out saves it explicitly, on, when the stored options lack it", () => {
    const { canRemoveCertificates, ...withoutIt } = stored;
    const sent = UpdateWindowsCertificateStorePkiSyncSchema.parse({
      syncOptions: { certificateNameSchema: "x-{{commonName}}" }
    }).syncOptions as Record<string, unknown>;
    const saved: Record<string, unknown> = {
      ...getPkiSyncProviderCapabilities(PkiSync.WindowsCertificateStore),
      ...resolvePkiSyncOptionsUpdate(PkiSync.WindowsCertificateStore, withoutIt, sent)
    };
    expect(canRemoveCertificates).toBe(false);
    expect(saved.canRemoveCertificates).toBe(true);
  });

  test("an empty list still clears bindings and key access", () => {
    expect(
      resolvePkiSyncOptionsUpdate(PkiSync.WindowsCertificateStore, stored, { iisBindings: [], privateKeyAccess: [] })
    ).toMatchObject({ iisBindings: [], privateKeyAccess: [] });
  });

  test("other sync types save what was sent", () => {
    const sent = { canRemoveCertificates: true };
    expect(resolvePkiSyncOptionsUpdate(PkiSync.AwsCertificateManager, stored, sent)).toBe(sent);
  });

  test("an update whose merged bindings can't fit in one script is refused", () => {
    const longest = Array.from({ length: 40 }, (_, i) => ({
      ...binding,
      siteName: `${"s".repeat(250)}${i}`,
      hostname: `${"h".repeat(60)}.${"h".repeat(60)}.${"h".repeat(60)}.example${i}.com`,
      sni: true
    }));
    expect(() =>
      resolvePkiSyncOptionsUpdate(PkiSync.WindowsCertificateStore, stored, { iisBindings: longest })
    ).toThrow("don't fit in one command to the server");
  });
});

describe("Windows Server Certificate Store settings that can't fit in one script", () => {
  const longBinding = (i: number) => ({
    ...binding,
    siteName: `${"s".repeat(250)}${i}`,
    hostname: `${"h".repeat(60)}.${"h".repeat(60)}.${"h".repeat(60)}.example${i}.com`,
    sni: true
  });

  test("are refused at save time, on the bindings field", () => {
    const result = options({ iisBindings: Array.from({ length: 50 }, (_, i) => longBinding(i)) });
    expect(result.success).toBe(false);
    const issue = result.error?.issues.find((i) => i.message.includes("don't fit in one command to the server"));
    expect(issue?.path).toEqual(["iisBindings"]);
  });

  test("the most bindings with typical names still fit", () => {
    const typical = Array.from({ length: 50 }, (_, i) => ({
      ...binding,
      siteName: `Default Web Site ${i}`,
      hostname: `shop${i}.example.com`,
      sni: true
    }));
    expect(options({ iisBindings: typical }).success).toBe(true);
  });

  test("settings that pass the check leave room for a 4096-bit certificate and an intermediate", () => {
    let count = 1;
    while (options({ iisBindings: Array.from({ length: count + 1 }, (_, i) => longBinding(i)) }).success) count += 1;
    const script = buildStoreInstallScript({
      ...installInput,
      pfx: sealedPfxPlaceholder(4298),
      chain: ["A".repeat(1932)],
      friendlyName: "x".repeat(200),
      bindings: Array.from({ length: count }, (_, i) => longBinding(i))
    });
    expect(script.length).toBeLessThanOrEqual(WINDOWS_RUN_COMMAND_MAX_CHARS);
  });
});

describe("Windows Server Certificate Store removal in several commands", () => {
  test("a removal too long for one command is split into commands that each fit, holding every copy once", () => {
    const retire = Array.from({ length: 2000 }, (_, i) => ({ thumbprint: String(i).padStart(40, "0"), store: "My" }));
    expect(buildStoreRemoveScript({ retire }).length).toBeGreaterThan(WINDOWS_RUN_COMMAND_MAX_CHARS);
    const commands = planStoreRemoveCommands({ retire, server: "x".repeat(60) });
    expect(commands.length).toBeGreaterThan(1);
    commands.forEach((command) => expect(command.script.length).toBeLessThanOrEqual(WINDOWS_RUN_COMMAND_MAX_CHARS));
    expect(commands.flatMap((command) => command.retire)).toEqual(retire.map((_, i) => i));
  });
});

describe("Windows Server Certificate Store intermediate certificates", () => {
  const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = () => globalThis.crypto.subtle.generateKey(ALG, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

  test("sends each intermediate and leaves out the certificate itself and the root", async () => {
    const [rootKeys, intermediateKeys, leafKeys] = await Promise.all([keys(), keys(), keys()]);
    const notBefore = new Date();
    const notAfter = new Date(Date.now() + 86400000);
    const root = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name: "CN=Root",
      notBefore,
      notAfter,
      signingAlgorithm: ALG,
      keys: rootKeys
    });
    const intermediate = await x509.X509CertificateGenerator.create({
      serialNumber: "02",
      subject: "CN=Intermediate",
      issuer: root.subject,
      notBefore,
      notAfter,
      signingAlgorithm: ALG,
      publicKey: intermediateKeys.publicKey,
      signingKey: rootKeys.privateKey
    });
    const leaf = await x509.X509CertificateGenerator.create({
      serialNumber: "03",
      subject: "CN=shop.example.com",
      issuer: intermediate.subject,
      notBefore,
      notAfter,
      signingAlgorithm: ALG,
      publicKey: leafKeys.publicKey,
      signingKey: intermediateKeys.privateKey
    });
    const thumbprint = (cert: x509.X509Certificate) =>
      nodeCrypto.createHash("sha1").update(Buffer.from(cert.rawData)).digest("hex").toUpperCase();
    const chain = [leaf, intermediate, root].map((cert) => cert.toString("pem")).join("\n");

    expect(intermediateCertificates(chain, thumbprint(leaf))).toEqual([
      Buffer.from(intermediate.rawData).toString("base64")
    ]);
    expect(intermediateCertificates(undefined, thumbprint(leaf))).toEqual([]);
  });

  test("the install script adds them to the Intermediate Certification Authorities store, never removing any", () => {
    const install = buildStoreInstallScript({ ...installInput, chain: ["AAAA"] });
    expect(install).toContain('"chain":["AAAA"]');
    expect(install).toContain("New-Object \"$X509.X509Store\" ('CA', 'LocalMachine')");
    expect(install).not.toContain("$caStore.Remove(");
    expect(install).not.toContain("'Root'");
  });
});

describe("Windows Server Certificate Store removal while bindings serve the certificate", () => {
  const assertion = getPkiSyncUnlinkAssertion(PkiSync.WindowsCertificateStore)!;
  const sync = (syncOptions: Record<string, unknown>) => ({ syncOptions, destinationConfig: {} });
  const pem = (type: "rsa" | "ec") =>
    (type === "rsa"
      ? nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
      : nodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    ).privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString();
  // Private keys stored for each certificate, kept as plain text by a pass-through KMS.
  const keys: Record<string, string> = { rsa: pem("rsa"), ec: pem("ec") };
  const certificateKeyDeps = {
    certificateDAL: {
      primaryNode: () => undefined,
      findActiveCertificatesByIds: async (ids: string[]) => ids.map((id) => ({ id, projectId: "project" }))
    },
    certificateSecretDAL: {
      findOne: async ({ certId }: { certId: string }) => {
        if (certId === "unreadable") throw new Error("KMS unavailable");
        return keys[certId] ? { encryptedPrivateKey: Buffer.from(keys[certId]) } : undefined;
      }
    },
    kmsDataKeyService: { getProjectCertificateKmsKeyId: async () => "kms" },
    kmsKeyService: {
      decryptWithKmsKey:
        async () =>
        async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
          cipherTextBlob
    }
  } as unknown as Parameters<typeof assertion>[0]["certificateKeyDeps"];
  const run = (syncOptions: Record<string, unknown>, remainingCertificateIds: string[]) =>
    assertion({
      pkiSync: sync(syncOptions),
      remainingCertificateCount: remainingCertificateIds.length,
      remainingCertificateIds,
      unlinkedAtDestinationCount: 1,
      certificateKeyDeps
    });

  test("unlinking the only certificate the bindings serve is refused when the sync removes certificates", async () => {
    await expect(run({ canRemoveCertificates: true, iisBindings: [binding] }, [])).rejects.toThrow(
      "unlinks the certificate the sync's IIS bindings serve"
    );
  });

  test("a remaining certificate the sync can't import is no replacement", async () => {
    for (const remaining of [["ec"], ["no-key"], ["unreadable"]]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(run({ canRemoveCertificates: true, iisBindings: [binding] }, remaining)).rejects.toThrow(
        "unlinks the certificate the sync's IIS bindings serve"
      );
    }
  });

  test("is refused with Remove certificates off too, since turning it on later would have every sync fail to delete it", async () => {
    await expect(run({ canRemoveCertificates: false, iisBindings: [binding] }, [])).rejects.toThrow(
      "unlinks the certificate the sync's IIS bindings serve"
    );
    await expect(run({ iisBindings: [binding] }, ["ec"])).rejects.toThrow(
      "unlinks the certificate the sync's IIS bindings serve"
    );
  });

  test("is allowed with a replacement or without bindings, whatever Remove certificates is", async () => {
    for (const canRemoveCertificates of [true, false]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(run({ canRemoveCertificates, iisBindings: [binding] }, ["ec", "rsa"])).resolves.toBeUndefined();
      // eslint-disable-next-line no-await-in-loop
      await expect(run({ canRemoveCertificates, iisBindings: [] }, [])).resolves.toBeUndefined();
    }
  });
});

describe("Windows Server Certificate Store record saved after an overlapping run", () => {
  const copy = (thumbprint: string) => ({ thumbprint, store: "My", certificateId: "c1" });
  const read = { server: "s", imported: [copy("A".repeat(40))] };

  test("keeps only what the other run added or changed, never what this run dropped from the record it read", () => {
    const next = { server: "s", imported: [] };
    expect(mergeOverlappingRecord({ read, stored: read, next })).toEqual(next);
    const stored = { server: "s", imported: [copy("A".repeat(40)), copy("B".repeat(40))] };
    expect(mergeOverlappingRecord({ read, stored, next })).toEqual({ server: "s", imported: [copy("B".repeat(40))] });
  });

  test("records of two different servers aren't merged", () => {
    const stored = { ...read, server: "other", imported: [copy("B".repeat(40))] };
    const next = { server: "s", imported: [] };
    expect(mergeOverlappingRecord({ read, stored, next })).toEqual(next);
  });

  test("keeps what the other run added on a new server, even a copy the old server's record also named", () => {
    const stored = { server: "new", imported: [copy("A".repeat(40))] };
    const next = { server: "new", imported: [] };
    expect(mergeOverlappingRecord({ read, stored, next })).toEqual(stored);
  });
});

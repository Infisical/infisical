import { PKCS12_ASCII_REQUIREMENT } from "@app/lib/validator/password-policy";

import {
  CreateLinuxServerPkiSyncSchema,
  LinuxServerPkiSyncConfigSchema,
  LinuxServerPkiSyncCredentialsSchema,
  LinuxServerPkiSyncOptionsSchema
} from "./linux-server-pki-sync-schemas";

const parseName = (certificateNameSchema: string) =>
  LinuxServerPkiSyncOptionsSchema.safeParse({ certificateNameSchema }).success;

const parsePath = (destinationPath: string) => LinuxServerPkiSyncConfigSchema.safeParse({ destinationPath }).success;

const parseHost = (host: string) =>
  LinuxServerPkiSyncConfigSchema.safeParse({ destinationPath: "/etc/ssl/certs", host }).success;

describe("Linux Server certificateNameSchema validation", () => {
  test("accepts a fixed name with no placeholder (single-certificate sync)", () => {
    expect(parseName("server")).toBe(true);
    expect(parseName("my-cert_v1.0")).toBe(true);
  });

  test("accepts the supported placeholders", () => {
    expect(parseName("{{commonName}}")).toBe(true);
    expect(parseName("{{certificateId}}")).toBe(true);
    expect(parseName("cert-{{shortCertificateId}}")).toBe(true);
    expect(parseName("{{profileId}}-{{commonName}}")).toBe(true);
  });

  test("rejects path separators in the compiled name", () => {
    // The name is a single file segment; slashes/backslashes are not allowed. Traversal is
    // impossible from a single segment: a format suffix is always appended (".." -> "...pem").
    expect(parseName("sub/dir")).toBe(false);
    expect(parseName("a\\b")).toBe(false);
  });

  test("rejects characters outside the allowed set", () => {
    expect(parseName("cert*")).toBe(false);
    expect(parseName("cert name")).toBe(false);
    expect(parseName("{{environment}}")).toBe(false);
  });

  test("requires a schema (rejects empty)", () => {
    expect(parseName("")).toBe(false);
    expect(LinuxServerPkiSyncOptionsSchema.safeParse({}).success).toBe(false);
  });
});

describe("Linux Server destinationPath validation", () => {
  test("accepts absolute POSIX paths", () => {
    expect(parsePath("/etc/ssl/certs")).toBe(true);
    expect(parsePath("/home/ec2-user/certs")).toBe(true);
  });

  test("rejects relative paths", () => {
    expect(parsePath("etc/ssl/certs")).toBe(false);
    expect(parsePath("./certs")).toBe(false);
  });

  test("rejects paths containing traversal", () => {
    expect(parsePath("/etc/../etc/certs")).toBe(false);
    expect(parsePath("/certs/..")).toBe(false);
  });

  test("rejects an empty path", () => {
    expect(parsePath("")).toBe(false);
  });
});

describe("Linux Server postSyncCommand validation", () => {
  const parseCommand = (postSyncCommand: string) =>
    LinuxServerPkiSyncOptionsSchema.safeParse({ certificateNameSchema: "server", postSyncCommand });

  test("accepts a single-line and a multi-line command", () => {
    expect(parseCommand("sudo systemctl reload nginx").success).toBe(true);
    expect(parseCommand("sudo systemctl reload nginx\nsudo systemctl reload haproxy").success).toBe(true);
  });

  test("accepts shell metacharacters, since the command is arbitrary shell by design", () => {
    expect(parseCommand("test -f {{certificatePath}} && sudo systemctl reload nginx || exit 1").success).toBe(true);
  });

  test("accepts the values that mean 'no command', leaving normalization to the service", () => {
    expect(parseCommand("").success).toBe(true);
    expect(parseCommand("   ").data?.postSyncCommand).toBe("");
    expect(
      LinuxServerPkiSyncOptionsSchema.safeParse({ certificateNameSchema: "server", postSyncCommand: null }).data
        ?.postSyncCommand
    ).toBeNull();
  });

  test("rejects a command beyond the length limit", () => {
    expect(parseCommand("a".repeat(8192)).success).toBe(true);
    expect(parseCommand("a".repeat(8193)).success).toBe(false);
  });

  test("is optional", () => {
    expect(LinuxServerPkiSyncOptionsSchema.safeParse({ certificateNameSchema: "server" }).success).toBe(true);
  });
});

describe("Linux Server target host validation", () => {
  test("accepts a host name, an FQDN and an IPv4 address", () => {
    expect(parseHost("server01")).toBe(true);
    expect(parseHost("server01.corp.example.com")).toBe(true);
    expect(parseHost("10.0.0.5")).toBe(true);
  });

  test("accepts a config with no host, because SSH connections carry their own", () => {
    expect(LinuxServerPkiSyncConfigSchema.safeParse({ destinationPath: "/etc/ssl/certs" }).success).toBe(true);
  });

  test("rejects a host carrying a scheme, port or path", () => {
    expect(parseHost("ssh://server01")).toBe(false);
    expect(parseHost("server01:22")).toBe(false);
    expect(parseHost("server01/certs")).toBe(false);
  });

  test("rejects a host with characters that are not valid in a host name", () => {
    expect(parseHost("server 01")).toBe(false);
    expect(parseHost("server_01")).toBe(false);
    expect(parseHost("-server01")).toBe(false);
    expect(parseHost("server01-")).toBe(false);
  });

  test("rejects an empty or whitespace-only host", () => {
    expect(parseHost("")).toBe(false);
    expect(parseHost("   ")).toBe(false);
  });
});

describe("Linux Server export password validation", () => {
  const parseCreate = (exportFormat: string, exportPassword?: string) =>
    CreateLinuxServerPkiSyncSchema.safeParse({
      name: "sync",
      connectionId: "connection",
      destinationConfig: { destinationPath: "/etc/ssl/certs" },
      syncOptions: { exportFormat, certificateNameSchema: "{{commonName}}" },
      credentials: exportPassword === undefined ? undefined : { exportPassword }
    });

  test("rejects a blank password for keystore formats", () => {
    expect(parseCreate("jks", "   ").success).toBe(false);
    expect(parseCreate("pkcs12", "   ").success).toBe(false);
    expect(parseCreate("jks").success).toBe(false);
  });

  test("rejects a non-ASCII PKCS#12 password and keeps accepting one for JKS", () => {
    expect(parseCreate("pkcs12", "P\u00e4ssw\u00f6rd-1234").error?.issues.map((issue) => issue.message)).toEqual([
      PKCS12_ASCII_REQUIREMENT.validationMessage
    ]);
    expect(parseCreate("pkcs12", "Export-Pass-123!").success).toBe(true);
    expect(parseCreate("jks", "P\u00e4ssw\u00f6rd-1234").success).toBe(true);
  });

  test("rejects a blank password for PEM too", () => {
    expect(parseCreate("pem", "   ").success).toBe(false);
  });

  test("keeps surrounding spaces in a real password", () => {
    expect(LinuxServerPkiSyncCredentialsSchema.parse({ exportPassword: " change it " }).exportPassword).toBe(
      " change it "
    );
  });
});

import { describe, expect, test } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

import { GcpServiceAccountAuthMethod, PamAccountType, PamSshAuthMethod } from "../pam/pam-enums";
import {
  buildGatewayConnectionTest,
  checksNewDefaultSchemaWithStoredCredential,
  CLOUD_CONNECTION_VALIDATORS,
  ORACLE_MAX_PASSWORD_LENGTH,
  TestConnectionMode,
  testVerifiesCredential
} from "./pam-account-connection-test";

const ORG_ID = "11111111-1111-1111-1111-111111111111";

const wireKeys = (request: unknown): string[] => Object.keys(JSON.parse(JSON.stringify(request)) as object);

describe("buildGatewayConnectionTest: MSSQL Windows authentication", () => {
  const connectionDetails = {
    host: "sql.corp.example.com",
    port: 1433,
    database: "master",
    sslEnabled: false,
    sslRejectUnauthorized: true
  };

  test("ntlm logins authenticate instead of degrading to a reachability check", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.MsSQL,
      connectionDetails,
      { authMethod: "ntlm", username: "svc_app", password: "pw", domain: "CORP" },
      ORG_ID,
      { allowNewerGatewayTests: true }
    );

    expect(result?.request.mode).toBe(TestConnectionMode.SQL);
    expect(result?.request).toMatchObject({ authMethod: "ntlm", domain: "CORP", username: "svc_app" });
  });

  test("kerberos logins carry the realm, kdc, and spn the gateway needs", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.MsSQL,
      connectionDetails,
      {
        authMethod: "kerberos",
        username: "svc_app",
        password: "pw",
        realm: "CORP.EXAMPLE.COM",
        kdcAddress: "dc1.corp.example.com",
        spn: "MSSQLSvc/sql.corp.example.com:1433"
      },
      ORG_ID,
      { allowNewerGatewayTests: true }
    );

    expect(result?.request.mode).toBe(TestConnectionMode.SQL);
    expect(result?.request).toMatchObject({
      authMethod: "kerberos",
      realm: "CORP.EXAMPLE.COM",
      kdcAddress: "dc1.corp.example.com",
      spn: "MSSQLSvc/sql.corp.example.com:1433"
    });
  });

  test("sql-login is unchanged and sends no Windows auth fields", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.MsSQL,
      connectionDetails,
      { authMethod: "sql-login", username: "sa", password: "pw" },
      ORG_ID
    );

    expect(result?.request).toMatchObject({ mode: TestConnectionMode.SQL, authMethod: "sql-login" });
    expect(result?.request).toMatchObject({ domain: undefined, realm: undefined });
  });

  test("callers that omit the opt keep the old reachability check", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.MsSQL,
      connectionDetails,
      { authMethod: "ntlm", username: "svc_app", password: "pw", domain: "CORP" },
      ORG_ID
    );

    expect(result?.request.mode).toBe(TestConnectionMode.Tcp);
  });

  test("an account with no credential still falls back to a reachability check", async () => {
    const result = await buildGatewayConnectionTest(PamAccountType.MsSQL, connectionDetails, null, ORG_ID);
    expect(result?.request.mode).toBe(TestConnectionMode.Tcp);
  });
});

describe("buildGatewayConnectionTest: SSH certificate authentication", () => {
  const connectionDetails = { host: "10.0.0.5", port: 22 };

  test("a minted certificate is sent as a real login attempt", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.SSH,
      connectionDetails,
      {
        authMethod: PamSshAuthMethod.Certificate,
        username: "ubuntu",
        privateKey: "PRIVATE_KEY",
        certificate: "SIGNED_CERT"
      },
      ORG_ID
    );

    expect(result?.request).toMatchObject({
      mode: TestConnectionMode.SSH,
      authMethod: PamSshAuthMethod.Certificate,
      username: "ubuntu",
      certificate: "SIGNED_CERT",
      privateKey: "PRIVATE_KEY"
    });
  });

  test("without a certificate there is nothing to log in with, so it stays a reachability check", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.SSH,
      connectionDetails,
      { authMethod: PamSshAuthMethod.Certificate, username: "ubuntu" },
      ORG_ID
    );

    expect(result?.request.mode).toBe(TestConnectionMode.Tcp);
  });

  test("password auth is unaffected", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.SSH,
      connectionDetails,
      { authMethod: PamSshAuthMethod.Password, username: "ubuntu", password: "pw" },
      ORG_ID
    );

    expect(result?.request).toMatchObject({ mode: TestConnectionMode.SSH, password: "pw" });
  });
});

describe("buildGatewayConnectionTest: Oracle", () => {
  const connectionDetails = {
    host: "oracle.corp.example.com",
    port: 1521,
    database: "FREEPDB1",
    sslEnabled: false,
    sslRejectUnauthorized: true
  };

  test("authenticates against the service name using the oracle dialect", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.OracleDB,
      connectionDetails,
      { username: "system", password: "pw" },
      ORG_ID,
      { allowNewerGatewayTests: true }
    );

    expect(result).toMatchObject({ host: "oracle.corp.example.com", port: 1521 });
    expect(result?.request).toMatchObject({
      mode: TestConnectionMode.SQL,
      dialect: "oracle",
      username: "system",
      password: "pw",
      database: "FREEPDB1"
    });
  });

  test("carries the SSL settings the gateway needs to pin the CA", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.OracleDB,
      { ...connectionDetails, port: 2484, sslEnabled: true, sslCertificate: "-----BEGIN CERTIFICATE-----" },
      { username: "system", password: "pw" },
      ORG_ID,
      { allowNewerGatewayTests: true }
    );

    expect(result?.request).toMatchObject({
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: "-----BEGIN CERTIFICATE-----"
    });
  });

  test("sends no Windows auth fields, which belong to MSSQL only", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.OracleDB,
      connectionDetails,
      { username: "system", password: "pw" },
      ORG_ID,
      { allowNewerGatewayTests: true }
    );

    expect(result?.request).not.toHaveProperty("authMethod");
    expect(result?.request).not.toHaveProperty("domain");
    expect(result?.request).not.toHaveProperty("spn");
  });

  test("an account with no credential falls back to a reachability check", async () => {
    const result = await buildGatewayConnectionTest(PamAccountType.OracleDB, connectionDetails, null, ORG_ID);
    expect(result?.request.mode).toBe(TestConnectionMode.Tcp);
  });

  test("callers that omit the opt keep a reachability check", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.OracleDB,
      connectionDetails,
      { username: "system", password: "pw" },
      ORG_ID
    );

    expect(result?.request.mode).toBe(TestConnectionMode.Tcp);
  });

  test("a password over the probe limit degrades to a reachability check", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.OracleDB,
      connectionDetails,
      { username: "system", password: "a".repeat(ORACLE_MAX_PASSWORD_LENGTH + 1) },
      ORG_ID,
      { allowNewerGatewayTests: true }
    );

    expect(result?.request.mode).toBe(TestConnectionMode.Tcp);
  });

  test("a password exactly at the probe limit still authenticates", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.OracleDB,
      connectionDetails,
      { username: "system", password: "a".repeat(ORACLE_MAX_PASSWORD_LENGTH) },
      ORG_ID,
      { allowNewerGatewayTests: true }
    );

    expect(result?.request).toMatchObject({ mode: TestConnectionMode.SQL, dialect: "oracle" });
  });

  test("the limit is Oracle-only and does not touch the other dialects", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.Postgres,
      { ...connectionDetails, port: 5432 },
      { authMethod: "password", username: "postgres", password: "a".repeat(64) },
      ORG_ID
    );

    expect(result?.request).toMatchObject({ mode: TestConnectionMode.SQL, dialect: "postgres" });
  });
});

describe("buildGatewayConnectionTest: ClickHouse", () => {
  const connectionDetails = {
    host: "clickhouse.example.com",
    port: 8123,
    database: "analytics",
    sslEnabled: false,
    sslRejectUnauthorized: true
  };

  test("carries the native port so both interfaces are checked before the account saves", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.ClickHouse,
      { ...connectionDetails, nativePort: 9000 },
      { username: "default", password: "pw" },
      ORG_ID
    );

    expect(result?.request.mode).toBe(TestConnectionMode.ClickHouse);
    expect(result?.request).toMatchObject({
      httpPort: 8123,
      nativePort: 9000,
      username: "default",
      database: "analytics",
      sslEnabled: false
    });
    expect(result?.port).toBe(8123);
    expect(result?.additionalPorts).toEqual([8123, 9000]);
  });

  test("a native-only account targets the native port and sends no HTTP port", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.ClickHouse,
      {
        host: "clickhouse.example.com",
        nativePort: 9440,
        database: "analytics",
        sslEnabled: true,
        sslRejectUnauthorized: true
      },
      { username: "default", password: "pw" },
      ORG_ID
    );

    expect(result?.request.mode).toBe(TestConnectionMode.ClickHouse);
    expect(result?.port).toBe(9440);
    expect(result?.request).toMatchObject({ nativePort: 9440, sslEnabled: true });
    expect(result?.additionalPorts).toEqual([9440]);
    expect(wireKeys(result!.request)).not.toContain("httpPort");
  });

  test("omits the native port when the server only serves HTTP", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.ClickHouse,
      connectionDetails,
      { username: "default", password: "pw" },
      ORG_ID
    );

    expect(result?.request.mode).toBe(TestConnectionMode.ClickHouse);
    expect(result?.request).toMatchObject({ httpPort: 8123 });
    expect(result?.additionalPorts).toEqual([8123]);
    expect(wireKeys(result!.request)).not.toContain("nativePort");
  });

  test("an edit without a new password still checks both ports, sending no credential", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.ClickHouse,
      { ...connectionDetails, nativePort: 9000 },
      { username: "default" },
      ORG_ID
    );

    expect(result?.request).toMatchObject({
      mode: TestConnectionMode.ClickHouse,
      probeOnly: true,
      httpPort: 8123,
      nativePort: 9000
    });
    expect(result?.additionalPorts).toEqual([8123, 9000]);
    expect(wireKeys(result!.request)).not.toContain("username");
    expect(wireKeys(result!.request)).not.toContain("password");
    expect(testVerifiesCredential(result!.request)).toBe(false);
  });

  test("an http-only edit without a new password stays a reachability check older gateways understand", async () => {
    const result = await buildGatewayConnectionTest(PamAccountType.ClickHouse, connectionDetails, null, ORG_ID);

    expect(result?.request).toEqual({ mode: TestConnectionMode.Tcp });
    expect(testVerifiesCredential(result!.request)).toBe(false);
  });

  test("a supplied password is a real credential check", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.ClickHouse,
      { ...connectionDetails, nativePort: 9000 },
      { username: "default", password: "pw" },
      ORG_ID
    );

    expect(testVerifiesCredential(result!.request)).toBe(true);
  });
});

describe("CLOUD_CONNECTION_VALIDATORS: GCP service account", () => {
  test("impersonation requires the org's service account ID suffix", async () => {
    await expect(
      CLOUD_CONNECTION_VALIDATORS[PamAccountType.GcpServiceAccount]!({
        connectionDetails: { serviceAccountEmail: "deploy-bot@my-project.iam.gserviceaccount.com" },
        credentials: { authMethod: GcpServiceAccountAuthMethod.Impersonation },
        orgId: ORG_ID,
        instanceConfigService: new FakeInstanceConfigService()
      })
    ).rejects.toThrow('end with "11111111-1111"');
  });
});

describe("buildGatewayConnectionTest: Postgres default schema", () => {
  const connectionDetails = {
    host: "db.example.com",
    port: 5432,
    database: "warehouse",
    sslEnabled: false,
    sslRejectUnauthorized: true
  };
  const credentials = { authMethod: "password", username: "reader", password: "pw" };

  test.each([PamAccountType.Postgres, PamAccountType.CockroachDB])(
    "%s sends the default schema when the account is saved, so the gateway can check it exists",
    async (accountType) => {
      const result = await buildGatewayConnectionTest(
        accountType,
        { ...connectionDetails, schema: "Analytics" },
        credentials,
        ORG_ID,
        { checkDefaultSchema: true }
      );

      expect(result?.request).toMatchObject({
        mode: TestConnectionMode.SQL,
        dialect: "postgres",
        database: "warehouse",
        schema: "Analytics"
      });
    }
  );

  test("scheduled checks leave the schema out, so a dropped schema is not read as a rejected credential", async () => {
    const result = await buildGatewayConnectionTest(
      PamAccountType.Postgres,
      { ...connectionDetails, schema: "analytics" },
      credentials,
      ORG_ID,
      { allowNewerGatewayTests: true }
    );

    expect(wireKeys(result!.request)).not.toContain("schema");
  });

  test("an account without a default schema sends none", async () => {
    const result = await buildGatewayConnectionTest(PamAccountType.Postgres, connectionDetails, credentials, ORG_ID, {
      checkDefaultSchema: true
    });

    expect(wireKeys(result!.request)).not.toContain("schema");
  });
});

describe("checksNewDefaultSchemaWithStoredCredential", () => {
  test("checks a new or changed schema when the target stays the same", () => {
    expect(checksNewDefaultSchemaWithStoredCredential({ nextSchema: "analytics", targetChanged: false })).toBe(true);
    expect(
      checksNewDefaultSchemaWithStoredCredential({
        previousSchema: "analytics",
        nextSchema: "reporting",
        targetChanged: false
      })
    ).toBe(true);
  });

  test("never sends the stored credential to a changed target", () => {
    expect(checksNewDefaultSchemaWithStoredCredential({ nextSchema: "analytics", targetChanged: true })).toBe(false);
  });

  test("leaves an unchanged or removed schema to the reachability check", () => {
    expect(
      checksNewDefaultSchemaWithStoredCredential({
        previousSchema: "analytics",
        nextSchema: "analytics",
        targetChanged: false
      })
    ).toBe(false);
    expect(checksNewDefaultSchemaWithStoredCredential({ previousSchema: "analytics", targetChanged: false })).toBe(
      false
    );
  });
});

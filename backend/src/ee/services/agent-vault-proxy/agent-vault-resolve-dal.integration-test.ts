import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultServiceType
} from "../agent-vault/agent-vault-enums";
import { agentVaultResolveDALFactory } from "./agent-vault-resolve-dal";

describe("agentVaultResolveDAL.findOwnerServices", () => {
  const h = setupIntegration();

  const databaseConfig = { host: "db.example.com", port: 5432, database: "app", tls: { enabled: true, verify: true } };

  const insertService = async (projectId: string, name: string, fields: Record<string, unknown>) => {
    const [row] = await h
      .db(TableName.AgentVaultService)
      .insert({
        projectId,
        name,
        credentialType: AgentVaultCredentialType.Basic,
        credentialConfig: JSON.stringify({ type: AgentVaultCredentialType.Basic }),
        ...fields
      })
      .returning("*");
    return row as { id: string; name: string };
  };

  const insertMcp = (projectId: string, name: string) =>
    insertService(projectId, name, {
      type: AgentVaultServiceType.Mcp,
      hostPattern: `${name}.example.com`,
      credentialType: AgentVaultCredentialType.Bearer,
      credentialConfig: JSON.stringify({ type: AgentVaultCredentialType.Bearer, headerName: "Authorization" }),
      config: JSON.stringify({
        serverUrl: `https://${name}.example.com/mcp`,
        transport: AgentVaultMcpTransport.StreamableHttp
      })
    });

  const insertDatabase = (projectId: string, name: string, type: AgentVaultServiceType, available?: boolean) =>
    insertService(projectId, name, {
      type,
      hostPattern: null,
      config: JSON.stringify(databaseConfig),
      ...(available === undefined ? {} : { availableThroughMcpGateways: available })
    });

  // One service of every kind the filter tells apart.
  const seedServices = async (projectId: string) => ({
    mcp: await insertMcp(projectId, "docs"),
    postgres: await insertDatabase(projectId, "orders", AgentVaultServiceType.Postgres),
    cockroach: await insertDatabase(projectId, "ledger", AgentVaultServiceType.Cockroachdb),
    hiddenPostgres: await insertDatabase(projectId, "payroll", AgentVaultServiceType.Postgres, false),
    mysql: await insertDatabase(projectId, "legacy", AgentVaultServiceType.Mysql)
  });

  test("should return MCP services and available PostgreSQL and CockroachDB services to an owner who reaches every bundle", async () => {
    // Setup
    const tn = await h.newTenant();
    await seedServices(tn.project.id);

    // Action
    const rows = await agentVaultResolveDALFactory(h.db).findOwnerServices({
      projectId: tn.project.id,
      accessBundleIds: null,
      grantedServiceIds: [],
      onPrimary: true
    });

    // Assert
    expect(rows.map((row) => row.name)).toEqual(["docs", "ledger", "orders"]);
  });

  test("should apply the same filter to services reached through a bundle", async () => {
    // Setup
    const tn = await h.newTenant();
    const services = await seedServices(tn.project.id);
    const [bundle] = await h
      .db(TableName.AgentVaultAccessBundle)
      .insert({ projectId: tn.project.id, name: "everything" })
      .returning("*");
    await h
      .db(TableName.AgentVaultAccessBundleService)
      .insert(Object.values(services).map((service) => ({ accessBundleId: bundle.id, serviceId: service.id })));

    // Action
    const rows = await agentVaultResolveDALFactory(h.db).findOwnerServices({
      projectId: tn.project.id,
      accessBundleIds: [bundle.id],
      grantedServiceIds: [],
      onPrimary: true
    });

    // Assert
    expect(rows.map((row) => row.name)).toEqual(["docs", "ledger", "orders"]);
    expect(rows.every((row) => row.accessBundleId === bundle.id)).toBe(true);
  });

  test("should not return a database turned off for MCP gateways to an owner who holds a direct grant on it", async () => {
    // Setup
    const tn = await h.newTenant();
    const services = await seedServices(tn.project.id);

    // Action
    const rows = await agentVaultResolveDALFactory(h.db).findOwnerServices({
      projectId: tn.project.id,
      accessBundleIds: [],
      grantedServiceIds: Object.values(services).map((service) => service.id),
      onPrimary: true
    });

    // Assert
    expect(rows.map((row) => row.name)).toEqual(["docs", "ledger", "orders"]);
    expect(rows.every((row) => row.accessBundleId === null)).toBe(true);
  });
});

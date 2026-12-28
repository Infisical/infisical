import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { ConnectionScope } from "../models/connection-scope";
import { GatewayRoute } from "../models/gateway-route";
import { describeConnectionUsageStoreContract, TUsageProject } from "../testing/connection-usage-store-contract";
import { AppConnectionStore } from "./app-connection-store";
import { ConnectionUsageStore } from "./connection-usage-store";

const h = setupIntegration();

const orgByProject = new Map<string, string>();

const newCa = async (projectId: string, name: string) => {
  const [ca] = await h.db(TableName.CertificateAuthority).insert({ projectId, name, status: "active" }).returning("*");
  return ca.id as string;
};

describeConnectionUsageStoreContract("ConnectionUsageStore", async () => ({
  store: new ConnectionUsageStore(poolStoreConnection(h.db)),
  newProject: async (): Promise<TUsageProject> => {
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id, environments: [] });
    orgByProject.set(project.id, org.id);
    return { id: project.id, name: project.name, slug: project.slug, type: project.type };
  },
  newConnection: async (project) => {
    const connection = await new AppConnectionStore(poolStoreConnection(h.db)).insert(
      AppConnection.create({
        name: `connection-${randomUUID()}`,
        provider: AppConnectionProvider.AWS,
        method: "access-key",
        scope: ConnectionScope.of({ orgId: orgByProject.get(project.id)!, projectId: project.id }),
        route: GatewayRoute.of({}),
        encryptedCredentials: Buffer.from("{}"),
        encryptedConfiguration: null
      })
    );
    return connection.id;
  },
  seed: {
    dnsZoneCa: async (project, type, dnsZoneConnectionId) => {
      await h.db(TableName.ExternalCertificateAuthority).insert({
        type,
        caId: await newCa(project.id, `ca-${randomUUID()}`),
        configuration: JSON.stringify({ dnsZones: [{ appConnectionId: dnsZoneConnectionId }] })
      });
    },
    devicePostureTemplate: async (project, name, connectionId) => {
      await h.db(TableName.PamAccountTemplate).insert({
        projectId: project.id,
        name,
        type: "postgres",
        policies: JSON.stringify({ "device-posture": { providers: [{ connectionId }] } })
      });
    },
    certificateRequest: async (project, status, dcvConnectionId) => {
      const [row] = await h
        .db(TableName.CertificateRequests)
        .insert({
          projectId: project.id,
          status,
          metadata: JSON.stringify({ zerossl: { dcvRecords: [{ appConnectionId: dcvConnectionId }] } })
        })
        .returning("*");
      return row.id as string;
    },
    honeyToken: async (project, status, connectionId) => {
      await h.db(TableName.HoneyToken).insert({
        name: `honey-token-${randomUUID()}`,
        type: "openai",
        status,
        projectId: project.id,
        encryptedCredentials: Buffer.from("{}"),
        secretsMapping: JSON.stringify({}),
        config: JSON.stringify({ managedBy: "organization", connectionId, openaiProjectId: "proj_decoys" })
      });
    }
  }
}));

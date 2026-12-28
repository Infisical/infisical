import { randomUUID } from "node:crypto";

import { TDbClient } from "@app/db";
import { ProjectType, TableName } from "@app/db/schemas";
import { TPlatformFactories } from "@app/domains/lib/testing/integration";

const DAY = 24 * 60 * 60 * 1000;

// Certificate Manager projects, certificates and certificate requests as the certificate lookups read them.
export const certificateFixture = (db: TDbClient, factories: TPlatformFactories) => {
  const newProject = async (orgId?: string) => {
    const projectOrgId = orgId ?? (await factories.organization()).id;
    const { project } = await factories.project({
      orgId: projectOrgId,
      type: ProjectType.CertificateManager,
      environments: []
    });
    return { orgId: projectOrgId, projectId: project.id };
  };

  const addCertificate = async ({
    projectId,
    serialNumber = randomUUID(),
    commonName = randomUUID(),
    fingerprintSha1,
    fingerprintSha256,
    deleted = false
  }: {
    projectId: string;
    serialNumber?: string;
    commonName?: string;
    fingerprintSha1?: string;
    fingerprintSha256?: string;
    deleted?: boolean;
  }) => {
    const [row] = await db(TableName.Certificate)
      .insert({
        projectId,
        status: "active",
        serialNumber,
        friendlyName: commonName,
        commonName,
        fingerprintSha1,
        fingerprintSha256,
        notBefore: new Date(Date.now() - DAY),
        notAfter: new Date(Date.now() + 30 * DAY),
        deletedAt: deleted ? new Date() : null
      })
      .returning("id");
    return row.id as string;
  };

  const addRequest = async (projectId: string, certificateId: string | null) => {
    const [row] = await db(TableName.CertificateRequests)
      .insert({ projectId, status: "issued", certificateId })
      .returning("id");
    return row.id as string;
  };

  return { newProject, addCertificate, addRequest };
};

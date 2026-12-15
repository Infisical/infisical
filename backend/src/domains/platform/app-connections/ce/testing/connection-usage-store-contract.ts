import { TConnectionUsageStore } from "../services/dependencies";

export type TUsageProject = { id: string; name: string; slug: string; type: string };

/** Writes the other products' rows that point at a connection. Postgres needs real ones behind every ID. */
export type TConnectionUsageSeeder = {
  secretSync(connectionId: string, project: TUsageProject, name: string): Promise<string>;
  secretRotation(
    connectionId: string,
    project: TUsageProject,
    name: string,
    options?: { inDeletedEnvironment?: boolean }
  ): Promise<string>;
  dataSource(connectionId: string, project: TUsageProject, name: string): Promise<string>;
  externalCa(
    project: TUsageProject,
    name: string,
    links: { appConnectionId?: string; dnsAppConnectionId?: string }
  ): Promise<string>;
  // A DigiCert or ZeroSSL CA keeps the connections its DNS zones validate through in its JSON configuration.
  dnsZoneCa(project: TUsageProject, type: "digicert" | "zerossl" | "acme", dnsZoneConnectionId: string): Promise<void>;
  devicePostureTemplate(project: TUsageProject, name: string, connectionId: string): Promise<void>;
  certificateRequest(
    project: TUsageProject,
    status: "pending_validation" | "issued",
    dcvConnectionId: string
  ): Promise<string>;
};

export type TConnectionUsageStoreHarness = {
  store: TConnectionUsageStore;
  newProject: () => Promise<TUsageProject>;
  newConnection: (project: TUsageProject) => Promise<string>;
  seed: TConnectionUsageSeeder;
};

const row = (project: TUsageProject, id: string, name: string) => ({
  id,
  name,
  projectId: project.id,
  projectName: project.name,
  projectSlug: project.slug,
  projectType: project.type
});

export const describeConnectionUsageStoreContract = (
  name: string,
  setup: () => Promise<TConnectionUsageStoreHarness>
) => {
  describe(`${name} (contract)`, () => {
    test("lists what each product runs through the connection, with its project", async () => {
      const { store, newProject, newConnection, seed } = await setup();
      const project = await newProject();
      const connectionId = await newConnection(project);
      const other = await newConnection(project);

      const syncId = await seed.secretSync(connectionId, project, "prod-sync");
      const rotationId = await seed.secretRotation(connectionId, project, "db-rotation");
      const dataSourceId = await seed.dataSource(connectionId, project, "repo-scan");
      const signingCaId = await seed.externalCa(project, "signing-ca", { appConnectionId: connectionId });
      const dnsCaId = await seed.externalCa(project, "dns-ca", { dnsAppConnectionId: connectionId });
      await seed.secretSync(other, project, "other-sync");
      await seed.secretRotation(connectionId, project, "deleted-env-rotation", { inDeletedEnvironment: true });

      const usage = await store.findUsage(connectionId);

      expect(usage.secretSyncs).toEqual([row(project, syncId, "prod-sync")]);
      expect(usage.secretRotations).toEqual([row(project, rotationId, "db-rotation")]);
      expect(usage.dataSources).toEqual([row(project, dataSourceId, "repo-scan")]);
      expect(usage.externalCas).toHaveLength(2);
      expect(usage.externalCas).toEqual(
        expect.arrayContaining([
          { ...row(project, signingCaId, "signing-ca"), appConnectionId: connectionId, dnsAppConnectionId: null },
          { ...row(project, dnsCaId, "dns-ca"), appConnectionId: null, dnsAppConnectionId: connectionId }
        ])
      );
    });

    test("names the PAM account templates that check devices with the connection", async () => {
      const { store, newProject, newConnection, seed } = await setup();
      const project = await newProject();
      const connectionId = await newConnection(project);
      await seed.devicePostureTemplate(project, "prod-db", connectionId);
      await seed.devicePostureTemplate(project, "staging-db", await newConnection(project));

      expect(await store.findDevicePostureTemplateNames(connectionId)).toEqual(["prod-db"]);
    });

    test("finds a DigiCert or ZeroSSL CA whose DNS zone validates through the connection", async () => {
      const { store, newProject, newConnection, seed } = await setup();
      const project = await newProject();
      const digicert = await newConnection(project);
      const acmeOnly = await newConnection(project);
      await seed.dnsZoneCa(project, "digicert", digicert);
      await seed.dnsZoneCa(project, "acme", acmeOnly);

      expect(await store.hasExternalCaValidatingThrough(digicert)).toBe(true);
      expect(await store.hasExternalCaValidatingThrough(acmeOnly)).toBe(false);
      expect(await store.hasExternalCaValidatingThrough(await newConnection(project))).toBe(false);
    });

    test("finds pending certificate requests with a ZeroSSL DNS record through the connection, up to a limit", async () => {
      const { store, newProject, newConnection, seed } = await setup();
      const project = await newProject();
      const connectionId = await newConnection(project);
      const first = await seed.certificateRequest(project, "pending_validation", connectionId);
      const second = await seed.certificateRequest(project, "pending_validation", connectionId);
      await seed.certificateRequest(project, "issued", connectionId);
      await seed.certificateRequest(project, "pending_validation", await newConnection(project));

      expect((await store.findPendingCertificateRequestIdsValidatingThrough(connectionId, 10)).sort()).toEqual(
        [first, second].sort()
      );
      expect(await store.findPendingCertificateRequestIdsValidatingThrough(connectionId, 1)).toHaveLength(1);
    });
  });
};

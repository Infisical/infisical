import { TConnectionUsageStore } from "../services/dependencies";

export type TUsageProject = { id: string; name: string; slug: string; type: string };

/** Writes the other products' rows that point at a connection. Postgres needs real ones behind every ID. */
export type TConnectionUsageSeeder = {
  // A DigiCert or ZeroSSL CA keeps the connections its DNS zones validate through in its JSON configuration.
  dnsZoneCa(project: TUsageProject, type: "digicert" | "zerossl" | "acme", dnsZoneConnectionId: string): Promise<void>;
  devicePostureTemplate(project: TUsageProject, name: string, connectionId: string): Promise<void>;
  certificateRequest(
    project: TUsageProject,
    status: "pending_validation" | "issued",
    dcvConnectionId: string
  ): Promise<string>;
  // An OpenAI honey token keeps the connection it checks and revokes through in its JSON config.
  honeyToken(project: TUsageProject, status: "active" | "triggered" | "revoked", connectionId: string): Promise<void>;
};

export type TConnectionUsageStoreHarness = {
  store: TConnectionUsageStore;
  newProject: () => Promise<TUsageProject>;
  newConnection: (project: TUsageProject) => Promise<string>;
  seed: TConnectionUsageSeeder;
};

export const describeConnectionUsageStoreContract = (
  name: string,
  setup: () => Promise<TConnectionUsageStoreHarness>
) => {
  describe(`${name} (contract)`, () => {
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

    test("counts the honey tokens that still check and revoke through the connection", async () => {
      const { store, newProject, newConnection, seed } = await setup();
      const project = await newProject();
      const connectionId = await newConnection(project);
      await seed.honeyToken(project, "active", connectionId);
      await seed.honeyToken(project, "triggered", connectionId);
      await seed.honeyToken(project, "revoked", connectionId);
      await seed.honeyToken(project, "active", await newConnection(project));

      expect(await store.countUnrevokedHoneyTokens(connectionId)).toBe(2);
      expect(await store.countUnrevokedHoneyTokens(await newConnection(project))).toBe(0);
    });
  });
};

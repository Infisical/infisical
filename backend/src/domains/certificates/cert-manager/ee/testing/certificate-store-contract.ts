import { randomUUID } from "node:crypto";

import { TCertificateStore } from "../services/dependencies";

type TNewCertificate = {
  projectId: string;
  serialNumber?: string;
  commonName?: string;
  fingerprintSha1?: string;
  fingerprintSha256?: string;
  deleted?: boolean;
};

type TCertificateStoreFixture = {
  store: TCertificateStore;
  newProject: (orgId?: string) => Promise<{ orgId: string; projectId: string }>;
  addCertificate: (certificate: TNewCertificate) => Promise<string>;
  // A request in the project for the certificate, or one that issued none for null.
  addRequest: (projectId: string, certificateId: string | null) => Promise<string>;
};

const randomSerial = () => randomUUID().replaceAll("-", "");

export const describeCertificateStoreContract = (name: string, setup: () => Promise<TCertificateStoreFixture>) => {
  const noIdentifiers = { serialNumbers: [] };

  describe(`${name}: findByAnyIdentifierInOrg`, () => {
    test("should find the org's certificates by any identifier given, deleted ones included", async () => {
      // Setup
      const { store, newProject, addCertificate } = await setup();
      const { orgId, projectId } = await newProject();
      const serialNumber = randomSerial();
      const [sha1, sha256] = [randomSerial(), randomSerial()];
      const byId = await addCertificate({ projectId });
      const bySerial = await addCertificate({ projectId, serialNumber, deleted: true });
      const bySha1 = await addCertificate({ projectId, fingerprintSha1: sha1 });
      const bySha256 = await addCertificate({ projectId, fingerprintSha256: sha256 });
      await addCertificate({ projectId });

      // Action
      const matches = await store.findByAnyIdentifierInOrg({
        orgId,
        certificateId: byId,
        serialNumbers: [serialNumber],
        fingerprintSha1: sha1,
        fingerprintSha256: sha256
      });

      // Assert
      expect(matches.map(({ id }) => id).sort()).toEqual([byId, bySerial, bySha1, bySha256].sort());
      expect(matches.find(({ id }) => id === bySerial)?.serialNumber).toBe(serialNumber);
    });

    test("should compare serials exactly", async () => {
      // Setup
      const { store, newProject, addCertificate } = await setup();
      const { orgId, projectId } = await newProject();
      const serialNumber = randomSerial();
      await addCertificate({ projectId, serialNumber });

      // Action
      const matches = await store.findByAnyIdentifierInOrg({ orgId, serialNumbers: [serialNumber.toUpperCase()] });

      // Assert
      expect(matches).toEqual([]);
    });

    test("should find nothing in another org, or in another project when one is given", async () => {
      // Setup
      const { store, newProject, addCertificate } = await setup();
      const { orgId, projectId } = await newProject();
      const sibling = await newProject(orgId);
      const other = await newProject();
      const serialNumber = randomSerial();
      const inSibling = await addCertificate({ projectId: sibling.projectId, serialNumber });
      const inOtherOrg = await addCertificate({ projectId: other.projectId });

      // Action
      const inProject = await store.findByAnyIdentifierInOrg({ orgId, projectId, serialNumbers: [serialNumber] });
      const acrossOrgs = await store.findByAnyIdentifierInOrg({ orgId, certificateId: inOtherOrg, serialNumbers: [] });

      // Assert
      expect(inProject).toEqual([]);
      expect(acrossOrgs).toEqual([]);
      expect(await store.findByAnyIdentifierInOrg({ orgId, serialNumbers: [serialNumber] })).toEqual([
        { id: inSibling, serialNumber }
      ]);
    });

    test("should find nothing when there is nothing to look up", async () => {
      // Setup
      const { store, newProject, addCertificate } = await setup();
      const { orgId, projectId } = await newProject();
      await addCertificate({ projectId });

      // Action
      const matches = await store.findByAnyIdentifierInOrg({ orgId, ...noIdentifiers });

      // Assert
      expect(matches).toEqual([]);
    });
  });

  describe(`${name}: findByCommonNameInOrg`, () => {
    test("should find the org's certificates by common name in any case, deleted ones included", async () => {
      // Setup
      const { store, newProject, addCertificate } = await setup();
      const { orgId, projectId } = await newProject();
      const other = await newProject();
      const commonName = `API-${randomUUID()}.acme.internal`;
      const live = await addCertificate({ projectId, commonName });
      const deleted = await addCertificate({ projectId, commonName: commonName.toLowerCase(), deleted: true });
      await addCertificate({ projectId: other.projectId, commonName });

      // Action
      const matches = await store.findByCommonNameInOrg({ orgId, commonName: commonName.toLowerCase(), limit: 10 });

      // Assert
      expect(matches.map(({ id }) => id).sort()).toEqual([live, deleted].sort());
    });

    test("should return at most limit certificates, and only the project's when one is given", async () => {
      // Setup
      const { store, newProject, addCertificate } = await setup();
      const { orgId, projectId } = await newProject();
      const sibling = await newProject(orgId);
      const commonName = `${randomUUID()}.acme.internal`;
      await addCertificate({ projectId, commonName });
      await addCertificate({ projectId, commonName });
      await addCertificate({ projectId, commonName });
      const inSibling = await addCertificate({ projectId: sibling.projectId, commonName });

      // Action
      const limited = await store.findByCommonNameInOrg({ orgId, commonName, limit: 2 });
      const inProject = await store.findByCommonNameInOrg({
        orgId,
        projectId: sibling.projectId,
        commonName,
        limit: 10
      });

      // Assert
      expect(limited).toHaveLength(2);
      expect(inProject.map(({ id }) => id)).toEqual([inSibling]);
    });
  });

  describe(`${name}: listRequestIdsByCertificateIds`, () => {
    test("should return the requests of the certificates and no others", async () => {
      // Setup
      const { store, newProject, addCertificate, addRequest } = await setup();
      const { projectId } = await newProject();
      const [first, second, other] = [
        await addCertificate({ projectId }),
        await addCertificate({ projectId }),
        await addCertificate({ projectId })
      ];
      const forFirst = await addRequest(projectId, first);
      const forSecond = await addRequest(projectId, second);
      await addRequest(projectId, other);
      await addRequest(projectId, null);

      // Action
      const ids = await store.listRequestIdsByCertificateIds([first, second]);

      // Assert
      expect(ids.sort()).toEqual([forFirst, forSecond].sort());
    });

    test("should return nothing for no certificates", async () => {
      // Setup
      const { store, newProject, addRequest } = await setup();
      const { projectId } = await newProject();
      await addRequest(projectId, null);

      // Action
      const ids = await store.listRequestIdsByCertificateIds([]);

      // Assert
      expect(ids).toEqual([]);
    });
  });
};

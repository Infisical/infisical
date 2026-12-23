import { IncidentContact } from "../models/incident-contact";
import { TIncidentContactStore } from "../services/dependencies";

// Orgs aren't owned by this store, so each backend creates its own.
export type TIncidentContactStoreFixture = {
  incidentContactStore: TIncidentContactStore;
  newOrg: () => Promise<string>;
  newSubOrg: (rootOrgId: string) => Promise<string>;
};

export const describeIncidentContactStoreContract = (
  name: string,
  setup: () => Promise<TIncidentContactStoreFixture>
) => {
  describe(`IncidentContactStore contract: ${name}`, () => {
    test("should keep each org's contacts to itself", async () => {
      // Setup
      const { incidentContactStore, newOrg } = await setup();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const contact = await incidentContactStore.insert(IncidentContact.create({ orgId, email: "sec@acme.com" }));
      await incidentContactStore.insert(IncidentContact.create({ orgId: otherOrgId, email: "sec@acme.com" }));

      // Action
      const listed = await incidentContactStore.listByOrg(orgId);
      const found = await incidentContactStore.findByEmail(orgId, "sec@acme.com");
      const deletedElsewhere = await incidentContactStore.deleteById(otherOrgId, contact.id);
      const deleted = await incidentContactStore.deleteById(orgId, contact.id);

      // Assert
      expect(listed.map((row) => row.id)).toEqual([contact.id]);
      expect(found?.id).toBe(contact.id);
      expect(deletedElsewhere).toBeNull();
      expect(deleted?.email).toBe("sec@acme.com");
      expect(await incidentContactStore.listByOrg(orgId)).toEqual([]);
      expect(await incidentContactStore.listByOrg(otherOrgId)).toHaveLength(1);
    });

    test("should count the contacts of a root org and its sub-orgs only", async () => {
      // Setup
      const { incidentContactStore, newOrg, newSubOrg } = await setup();
      const rootOrgId = await newOrg();
      const subOrgId = await newSubOrg(rootOrgId);
      const otherOrgId = await newOrg();
      await incidentContactStore.insert(IncidentContact.create({ orgId: rootOrgId, email: "a@acme.com" }));
      await incidentContactStore.insert(IncidentContact.create({ orgId: subOrgId, email: "b@acme.com" }));
      await incidentContactStore.insert(IncidentContact.create({ orgId: otherOrgId, email: "c@acme.com" }));

      // Action
      const count = await incidentContactStore.countInOrgTree(rootOrgId);

      // Assert
      expect(count).toBe(2);
    });
  });
};

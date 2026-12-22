import { randomUUID } from "node:crypto";

import { InMemoryInstanceEmailDomains } from "../../testing/in-memory-instance-email-domains";
import { InstanceEmailDomainService } from "./service";

const arrange = () => {
  const emailDomains = new InMemoryInstanceEmailDomains();
  return { service: new InstanceEmailDomainService(emailDomains), emailDomains };
};

describe("InstanceEmailDomainService", () => {
  test("should assign, list and delete through Organizations' instance admin methods", async () => {
    // Setup
    const { service, emailDomains } = arrange();
    const orgId = randomUUID();

    // Action
    const assigned = await service.assignEmailDomain({ orgId, domain: "example.com" });
    const listed = await service.listEmailDomains({ offset: 0, limit: 10 });
    const deleted = await service.deleteEmailDomain(assigned.id);

    // Assert
    expect(assigned).toMatchObject({ orgId, domain: "example.com", status: "verified" });
    expect(listed).toMatchObject({ emailDomains: [{ id: assigned.id, orgName: null }], total: 1 });
    expect(deleted).toEqual(assigned);
    expect(emailDomains.rows.size).toBe(0);
  });
});

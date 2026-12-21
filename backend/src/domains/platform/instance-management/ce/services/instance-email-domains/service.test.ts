import { randomUUID } from "node:crypto";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { InMemoryInstanceEmailDomains } from "../../testing/in-memory-instance-email-domains";
import { InstanceEmailDomainService } from "./service";

const NO_SSO = { samlSSO: false, ldap: false, oidcSSO: false };

const arrange = ({ isCloud = false, sso = true }: { isCloud?: boolean; sso?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  licenseService.instance.features = { ...testFeatures(), ...NO_SSO, ldap: sso };
  const { organizationStore, organizationsService } = buildOrganizations({ ...accessControl, licenseService });
  const org = actorOrg();
  organizationStore.add(org);
  const emailDomains = new InMemoryInstanceEmailDomains();
  const service = new InstanceEmailDomainService(emailDomains, organizationsService!, licenseService, isCloud);
  return { service, emailDomains, organizationStore, org };
};

describe("InstanceEmailDomainService.assignEmailDomain", () => {
  test("should give a root org the domain when the instance's plan has an SSO method", async () => {
    // Setup
    const { service, emailDomains, org } = arrange();

    // Action
    const assigned = await service.assignEmailDomain({ orgId: org.id, domain: "example.com" });

    // Assert
    expect(assigned).toMatchObject({ orgId: org.id, domain: "example.com", status: "verified" });
    expect(emailDomains.rows.size).toBe(1);
  });

  test("should refuse on a self-hosted instance whose plan has no SSO method", async () => {
    // Setup
    const { service, emailDomains, org } = arrange({ sso: false });

    // Action
    const result = service.assignEmailDomain({ orgId: org.id, domain: "example.com" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to add email domain due to plan restriction. Upgrade plan to use email domain verification."
      })
    );
    expect(emailDomains.rows.size).toBe(0);
  });

  test("should not check the instance's plan on Infisical Cloud", async () => {
    // Setup
    const { service, org } = arrange({ isCloud: true, sso: false });

    // Action
    const assigned = await service.assignEmailDomain({ orgId: org.id, domain: "example.com" });

    // Assert
    expect(assigned.domain).toBe("example.com");
  });

  test("should refuse an org that does not exist", async () => {
    // Setup
    const { service } = arrange();
    const orgId = randomUUID();

    // Action
    const result = service.assignEmailDomain({ orgId, domain: "example.com" });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` })
    );
  });

  test("should refuse a sub-org", async () => {
    // Setup
    const { service, organizationStore, org } = arrange();
    const subOrg = actorOrg({ rootOrgId: org.id, parentOrgId: org.id });
    organizationStore.add(subOrg);

    // Action
    const result = service.assignEmailDomain({ orgId: subOrg.id, domain: "example.com" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});

describe("InstanceEmailDomainService.listEmailDomains and deleteEmailDomain", () => {
  test("should list every org's domains and delete one by id, returning it as it was", async () => {
    // Setup
    const { service, org } = arrange();
    const assigned = await service.assignEmailDomain({ orgId: org.id, domain: "example.com" });

    // Action
    const listed = await service.listEmailDomains({ offset: 0, limit: 10 });
    const deleted = await service.deleteEmailDomain(assigned.id);

    // Assert
    expect(listed).toMatchObject({ emailDomains: [{ id: assigned.id, orgName: null }], total: 1 });
    expect(deleted).toEqual(assigned);
    expect((await service.listEmailDomains({ offset: 0, limit: 10 })).total).toBe(0);
  });
});

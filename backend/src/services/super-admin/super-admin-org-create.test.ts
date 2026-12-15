import { expect, test, vi } from "vitest";

import { OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";

import { superAdminServiceFactory } from "./super-admin-service";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const USER_ID = "00000000-0000-4000-8000-000000000002";

const build = () => {
  const tx = { executionPromise: Promise.resolve() };
  const addMember = vi.fn().mockResolvedValue({});
  const findOrCreateInvitees = vi.fn(async (emails: string[]) =>
    emails.map((email) => ({ id: USER_ID, email, username: email, isAccepted: true }))
  );
  const deps = {
    userDAL: {
      findById: vi.fn().mockResolvedValue({ id: "admin", firstName: "Ada", email: "admin@example.com" })
    },
    licenseService: { getInstanceEntitlements: () => ({ plan: () => ({ isLimited: () => false }) }) },
    orgDAL: { transaction: vi.fn((fn: (trx: unknown) => unknown) => fn(tx)) },
    orgService: { createOrganization: vi.fn().mockResolvedValue({ id: ORG_ID, name: "Acme" }) },
    orgUserMembershipService: { within: vi.fn(() => ({ addMember })) },
    inviteeAccountService: { within: vi.fn(() => ({ findOrCreateInvitees })) },
    usageMeteringService: { syncSeats: vi.fn(), emit: vi.fn() },
    smtpService: { sendMail: vi.fn() }
  };
  return { service: superAdminServiceFactory(deps as never), deps, addMember, findOrCreateInvitees };
};

test("should make each invited address an org admin once, however its case is written", async () => {
  // Setup
  const { service, deps, addMember, findOrCreateInvitees } = build();

  // Action
  await service.createOrganization(
    { name: "Acme", inviteAdminEmails: ["Invitee@Example.com", "invitee@example.com"] },
    { id: "admin" } as never
  );

  // Assert
  expect(findOrCreateInvitees).toHaveBeenCalledWith(["invitee@example.com"]);
  expect(addMember).toHaveBeenCalledTimes(1);
  expect(addMember).toHaveBeenCalledWith({
    orgId: ORG_ID,
    actor: expect.objectContaining({ id: USER_ID }) as unknown,
    roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
    customRoleIds: new Map(),
    status: OrgMembershipStatus.Accepted,
    inviteEmail: "invitee@example.com"
  });
  expect(deps.smtpService.sendMail).toHaveBeenCalledTimes(1);
});

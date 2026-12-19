import { describe, expect, it } from "vitest";

import { CaType } from "@app/hooks/api/ca/enums";

import {
  caDeleteReason,
  pkiAdminPath,
  resolvePkiDetailGate,
  resolvePkiRowGate,
  roleOptionsFor,
  soleAdminLockReason
} from "./gates";
import { PkiResourceRole, PkiResourceType } from "./types";

const RESOURCE_TYPES = [
  PkiResourceType.CertificateAuthority,
  PkiResourceType.CertificatePolicy,
  PkiResourceType.CertificateProfile
] as const;

describe("roleOptionsFor", () => {
  const INTERNAL_ONLY_ACTIONS = /renew|CRL|intermediate|cross-sign|auto-renewal/i;

  it.each(Object.values(CaType).filter((type) => type !== CaType.INTERNAL))(
    "names no internal-only CA action for an external %s CA",
    (caType) => {
      const options = roleOptionsFor({
        resourceType: PkiResourceType.CertificateAuthority,
        caType
      });
      options.forEach((option) => expect(option.description).not.toMatch(INTERNAL_ONLY_ACTIONS));
    }
  );

  it("names the internal-only actions for an internal CA Operator", () => {
    const operator = roleOptionsFor({
      resourceType: PkiResourceType.CertificateAuthority,
      caType: CaType.INTERNAL
    }).find((option) => option.value === PkiResourceRole.Operator);
    expect(operator?.description).toMatch(/renew CA certificate/);
  });
});

describe("soleAdminLockReason", () => {
  const resourceType = PkiResourceType.CertificatePolicy;
  const actingAdmin = { role: PkiResourceRole.Admin, countsAsAdmin: true };
  const inactiveAdmin = { role: PkiResourceRole.Admin, countsAsAdmin: false };

  it("locks the sole acting Admin", () => {
    expect(soleAdminLockReason({ grant: actingAdmin, adminCount: 1, resourceType })).toBe(
      "At least one Admin must remain on this certificate policy."
    );
  });

  it("does not lock an Admin who cannot act beside one acting Admin", () => {
    expect(
      soleAdminLockReason({ grant: inactiveAdmin, adminCount: 1, resourceType })
    ).toBeUndefined();
  });

  it("does not lock either of two acting Admins", () => {
    expect(
      soleAdminLockReason({ grant: actingAdmin, adminCount: 2, resourceType })
    ).toBeUndefined();
  });

  it("locks nothing when no Admin can act", () => {
    expect(
      soleAdminLockReason({ grant: actingAdmin, adminCount: 0, resourceType })
    ).toBeUndefined();
    expect(
      soleAdminLockReason({ grant: inactiveAdmin, adminCount: 0, resourceType })
    ).toBeUndefined();
  });

  it("never locks an Operator", () => {
    expect(
      soleAdminLockReason({
        grant: { role: PkiResourceRole.Operator, countsAsAdmin: false },
        adminCount: 1,
        resourceType
      })
    ).toBeUndefined();
  });
});

describe.each(RESOURCE_TYPES)("resolvePkiRowGate for %s", (resourceType) => {
  it("fails closed while loading", () => {
    expect(
      resolvePkiRowGate({
        resourceType,
        role: "admin",
        isProjectAdmin: true,
        isLoading: true,
        isError: false
      })
    ).toEqual({
      editReason: "Loading access...",
      deleteReason: "Loading access..."
    });
  });

  it("fails closed when the query errors or returns no data", () => {
    expect(
      resolvePkiRowGate({
        resourceType,
        isLoading: false,
        isError: true
      })
    ).toEqual({
      editReason: "Could not load your access.",
      deleteReason: "Could not load your access."
    });

    expect(
      resolvePkiRowGate({
        resourceType,
        isLoading: false,
        isError: false,
        hasData: false
      })
    ).toEqual({
      editReason: "Could not load your access.",
      deleteReason: "Could not load your access."
    });
  });

  it("allows edit and delete for an Admin", () => {
    expect(
      resolvePkiRowGate({
        resourceType,
        role: "admin",
        isProjectAdmin: false,
        isLoading: false
      })
    ).toEqual({
      editReason: undefined,
      deleteReason: undefined
    });
  });

  it("allows edit and blocks delete for an Operator", () => {
    const result = resolvePkiRowGate({
      resourceType,
      role: "operator",
      isProjectAdmin: false,
      isLoading: false
    });

    expect(result.editReason).toBeUndefined();
    expect(result.deleteReason).toMatch(/^You need Admin access on this /);
  });

  it("blocks both edit and delete for an unowned Product Admin with Get admin access guidance", () => {
    const result = resolvePkiRowGate({
      resourceType,
      role: undefined,
      isProjectAdmin: true,
      isLoading: false
    });

    expect(result.editReason).toMatch(/^Get admin access to change this /);
    expect(result.deleteReason).toMatch(/^Get admin access to perform this action on this /);
  });

  it("blocks both edit and delete for a Product Member without a resource role", () => {
    const result = resolvePkiRowGate({
      resourceType,
      role: undefined,
      isProjectAdmin: false,
      isLoading: false
    });

    expect(result.editReason).toMatch(/^You need Admin or Operator access on this /);
    expect(result.deleteReason).toMatch(/^You need Admin access on this /);
  });
});

describe("caDeleteReason", () => {
  const CA = PkiResourceType.CertificateAuthority;
  const adminRow = resolvePkiRowGate({
    resourceType: CA,
    role: "admin",
    isProjectAdmin: false,
    isLoading: false
  });
  const adminDetail = resolvePkiDetailGate({
    resourceType: CA,
    caps: {
      canRead: true,
      canEdit: true,
      canDelete: true,
      canManageAccess: true,
      isProjectAdmin: false,
      isImplicitAdmin: false
    },
    isLoading: false
  });

  it("blocks deleting a protected internal CA from its row and its page alike, naming where to turn it off", () => {
    const row = caDeleteReason({
      gate: adminRow,
      caType: CaType.INTERNAL,
      hasDeleteProtection: true
    });
    const detail = caDeleteReason({
      gate: adminDetail,
      caType: CaType.INTERNAL,
      hasDeleteProtection: true
    });
    expect(row).toBe(
      "Turn off delete protection in the Settings card on this certificate authority's page before deleting it."
    );
    expect(detail).toBe(row);
  });

  it.each(Object.values(CaType).filter((type) => type !== CaType.INTERNAL))(
    "blocks deleting a protected external %s CA with a sentence",
    (caType) => {
      expect(caDeleteReason({ gate: adminRow, caType, hasDeleteProtection: true })).toBe(
        "Turn off delete protection on this certificate authority before deleting it."
      );
    }
  );

  it("allows an Admin to delete an unprotected CA", () => {
    expect(
      caDeleteReason({ gate: adminRow, caType: CaType.INTERNAL, hasDeleteProtection: false })
    ).toBeUndefined();
  });

  it("gives the access reason first when the caller is not an Admin", () => {
    const operatorRow = resolvePkiRowGate({
      resourceType: CA,
      role: "operator",
      isProjectAdmin: false,
      isLoading: false
    });
    expect(
      caDeleteReason({ gate: operatorRow, caType: CaType.INTERNAL, hasDeleteProtection: true })
    ).toBe("You need Admin access on this certificate authority.");
  });
});

describe.each(RESOURCE_TYPES)("a Product Admin who holds Operator on a %s", (resourceType) => {
  const MANAGE_ACCESS =
    /^You need Admin access on this .+\. Use Manage access to make yourself Admin\.$/;

  it("is pointed to Manage access, not Get admin access, on the row and the detail page", () => {
    const row = resolvePkiRowGate({
      resourceType,
      role: "operator",
      isProjectAdmin: true,
      isLoading: false
    });
    const detail = resolvePkiDetailGate({
      resourceType,
      caps: {
        canRead: true,
        canEdit: true,
        canDelete: false,
        canManageAccess: true,
        isProjectAdmin: true,
        isImplicitAdmin: false
      },
      isLoading: false
    });
    expect(row.editReason).toBeUndefined();
    expect(row.deleteReason).toMatch(MANAGE_ACCESS);
    expect(detail).toEqual(row);
  });

  it("is not offered the Get admin access button", () => {
    expect(pkiAdminPath({ role: "operator", isProjectAdmin: true })).toBe("manage-access");
    expect(pkiAdminPath({ role: undefined, isProjectAdmin: true })).toBe("get-admin-access");
  });
});

describe.each(RESOURCE_TYPES)("resolvePkiDetailGate for %s", (resourceType) => {
  it("fails closed while loading", () => {
    expect(
      resolvePkiDetailGate({
        resourceType,
        caps: {
          canRead: true,
          canEdit: true,
          canDelete: true,
          canManageAccess: true,
          isProjectAdmin: true,
          isImplicitAdmin: false
        },
        isLoading: true
      })
    ).toEqual({
      editReason: "Loading access...",
      deleteReason: "Loading access..."
    });
  });

  it("fails closed when capabilities are missing", () => {
    expect(
      resolvePkiDetailGate({
        resourceType,
        caps: undefined,
        isLoading: false
      })
    ).toEqual({
      editReason: "Could not load your access.",
      deleteReason: "Could not load your access."
    });

    expect(
      resolvePkiDetailGate({
        resourceType,
        caps: null,
        isLoading: false
      })
    ).toEqual({
      editReason: "Could not load your access.",
      deleteReason: "Could not load your access."
    });
  });

  it("allows edit and delete for an Admin", () => {
    expect(
      resolvePkiDetailGate({
        resourceType,
        caps: {
          canRead: true,
          canEdit: true,
          canDelete: true,
          canManageAccess: true,
          isProjectAdmin: false,
          isImplicitAdmin: false
        },
        isLoading: false
      })
    ).toEqual({
      editReason: undefined,
      deleteReason: undefined
    });
  });

  it("allows edit and blocks delete for an Operator", () => {
    const result = resolvePkiDetailGate({
      resourceType,
      caps: {
        canRead: true,
        canEdit: true,
        canDelete: false,
        canManageAccess: false,
        isProjectAdmin: false,
        isImplicitAdmin: false
      },
      isLoading: false
    });

    expect(result.editReason).toBeUndefined();
    expect(result.deleteReason).toMatch(/^You need Admin access on this /);
  });

  it("blocks both edit and delete for an unowned Product Admin with Get admin access guidance", () => {
    const result = resolvePkiDetailGate({
      resourceType,
      caps: {
        canRead: true,
        canEdit: false,
        canDelete: false,
        canManageAccess: true,
        isProjectAdmin: true,
        isImplicitAdmin: true
      },
      isLoading: false
    });

    expect(result.editReason).toMatch(/^Get admin access to change this /);
    expect(result.deleteReason).toMatch(/^Get admin access to perform this action on this /);
  });

  it("blocks both edit and delete for a Product Member without a resource role", () => {
    const result = resolvePkiDetailGate({
      resourceType,
      caps: {
        canRead: true,
        canEdit: false,
        canDelete: false,
        canManageAccess: false,
        isProjectAdmin: false,
        isImplicitAdmin: false
      },
      isLoading: false
    });

    expect(result.editReason).toMatch(/^You need Admin or Operator access on this /);
    expect(result.deleteReason).toMatch(/^You need Admin access on this /);
  });
});

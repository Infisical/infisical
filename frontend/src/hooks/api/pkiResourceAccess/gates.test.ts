import { describe, expect, it } from "vitest";

import { resolvePkiDetailGate, resolvePkiRowGate } from "./gates";
import { PkiResourceType } from "./types";

const RESOURCE_TYPES = [
  PkiResourceType.CertificateAuthority,
  PkiResourceType.CertificatePolicy,
  PkiResourceType.CertificateProfile
] as const;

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
        isLoading: true,
        isError: false
      })
    ).toEqual({
      editReason: "Loading access...",
      deleteReason: "Loading access..."
    });
  });

  it("fails closed when the query errors or capabilities are missing", () => {
    expect(
      resolvePkiDetailGate({
        resourceType,
        caps: undefined,
        isLoading: false,
        isError: true
      })
    ).toEqual({
      editReason: "Could not load your access.",
      deleteReason: "Could not load your access."
    });

    expect(
      resolvePkiDetailGate({
        resourceType,
        caps: null,
        isLoading: false,
        isError: false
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

import { describe, expect, it } from "vitest";

import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { CaType } from "@app/hooks/api/ca/enums";
import { CertificateIssuerKind, CertSource, CertStatus } from "@app/hooks/api/certificates/enums";
import { ProjectType } from "@app/hooks/api/projects/types";

import {
  canRenewOnExistingKeyPair,
  canRevokeAfterDeletion,
  getApplicationCertificateAccess,
  getCertificateDeletedBySummary,
  getCertificateDeletionWarning,
  getCertificateDisplayStatus,
  getPendingRevocationRequestLink,
  getPendingRevocationState,
  isRemovedFromSyncDestination,
  PENDING_REVOCATION_REASON,
  REPLACEABLE_REVOCATION_REASON
} from "./CertificatesTable.utils";

// Each rule is "<action>" on certificates, or "<action>:<subject>".
const abilityAllowing = (...rules: string[]) => ({
  can: (action: string, subjectType: string) =>
    rules.includes(subjectType === "certificates" ? action : `${action}:${subjectType}`)
});

describe("getApplicationCertificateAccess", () => {
  const applicationName = "payments";

  it("blocks every action for a project admin who is not on the application", () => {
    const access = getApplicationCertificateAccess({
      applicationName,
      permission: abilityAllowing("read", "list")
    });

    expect(access).toMatchObject({
      canRenew: false,
      canEdit: false,
      canDelete: false,
      canManagePkiSyncs: false
    });
    expect(access.managePkiSyncsBlockedReason).toBe(
      "You need the Admin role on payments to manage PKI syncs for this certificate."
    );
    expect(access.renewBlockedReason).toBe(
      "You need the Operator or Admin role on payments to renew this certificate."
    );
    expect(access.editMetadataBlockedReason).toBe(
      "You need the Operator or Admin role on payments to edit this certificate's metadata."
    );
    expect(access.revokeBlockedReason).toBe(
      "You need the Admin role on payments to revoke this certificate."
    );
    expect(access.deleteBlockedReason).toBe(
      "You need the Admin role on payments to delete this certificate."
    );
  });

  it("lets an operator renew but not revoke or delete", () => {
    const access = getApplicationCertificateAccess({
      applicationName,
      permission: abilityAllowing(
        "read",
        "list",
        "create",
        "edit",
        "import",
        "read:pki-syncs",
        "list:pki-syncs",
        "sync-certificates:pki-syncs"
      )
    });

    expect(access).toMatchObject({
      canRenew: true,
      canEdit: true,
      canDelete: false,
      canManagePkiSyncs: false
    });
    expect(access.managePkiSyncsBlockedReason).toBeDefined();
    expect(access.renewBlockedReason).toBeUndefined();
    expect(access.editBlockedReason).toBeUndefined();
    expect(access.editMetadataBlockedReason).toBeUndefined();
    expect(access.deleteBlockedReason).toBeDefined();
  });

  it("allows everything for an application admin", () => {
    const access = getApplicationCertificateAccess({
      applicationName,
      permission: abilityAllowing("read", "list", "create", "edit", "delete", "edit:pki-syncs")
    });

    expect(access).toEqual({
      canRenew: true,
      canEdit: true,
      canDelete: true,
      canRevoke: true,
      canManagePkiSyncs: true
    });
  });

  it("keeps actions disabled without blaming a role while the ability loads", () => {
    const access = getApplicationCertificateAccess({ applicationName });

    expect(access).toEqual({
      canRenew: false,
      canEdit: false,
      canDelete: false,
      canRevoke: false,
      canManagePkiSyncs: false
    });
  });

  describe("revoke", () => {
    const operator = abilityAllowing("read", "list", "create", "edit", "request-revocation");

    it("lets an operator request a revocation when a revocation policy covers the certificate", () => {
      const access = getApplicationCertificateAccess({
        applicationName,
        permission: operator,
        isRevocationApprovalRequired: true
      });

      expect(access.canRevoke).toBe(true);
      expect(access.canDelete).toBe(false);
      expect(access.revokeBlockedReason).toBeUndefined();
    });

    it("blocks an operator when no revocation policy covers the certificate", () => {
      const access = getApplicationCertificateAccess({
        applicationName,
        permission: operator,
        isRevocationApprovalRequired: false
      });

      expect(access.canRevoke).toBe(false);
      expect(access.revokeBlockedReason).toBe(
        "You need the Admin role on payments to revoke this certificate."
      );
    });

    it("blocks a member who can't request a revocation, even when a policy covers the certificate", () => {
      const access = getApplicationCertificateAccess({
        applicationName,
        permission: abilityAllowing("read", "list"),
        isRevocationApprovalRequired: true
      });

      expect(access.canRevoke).toBe(false);
      expect(access.revokeBlockedReason).toBe(
        "You need the Operator or Admin role on payments to revoke this certificate."
      );
    });

    it("lets an admin revoke whether or not a policy covers the certificate", () => {
      [true, false].forEach((isRevocationApprovalRequired) => {
        const access = getApplicationCertificateAccess({
          applicationName,
          permission: abilityAllowing("read", "list", "delete"),
          isRevocationApprovalRequired
        });

        expect(access.canRevoke).toBe(true);
        expect(access.revokeBlockedReason).toBeUndefined();
      });
    });
  });
});

describe("getPendingRevocationRequestLink", () => {
  it("opens the request from the Approval Requests inbox, not the legacy Approvals page", () => {
    const link = getPendingRevocationRequestLink(
      { id: "project-1", orgId: "org-1", type: ProjectType.CertificateManager },
      "request-1"
    );

    expect(link).toMatchObject({ params: { _splat: "approvals/request-1" } });
    expect(link.search).toEqual({ policyType: "cert-revocation", from: "root-requests" });
  });
});

describe("getPendingRevocationState", () => {
  const decidable = { approversCanNoLongerApprove: false };
  const undecidable = { approversCanNoLongerApprove: true };

  it("blocks Revoke while a revocation policy covers the certificate", () => {
    expect(
      getPendingRevocationState({
        pendingRequest: decidable,
        isRevoked: false,
        isRevocationApprovalRequired: true
      })
    ).toEqual({
      isPending: true,
      revokeBlockedReason: PENDING_REVOCATION_REASON,
      revokeReplacesRequestReason: undefined
    });
  });

  it("lets Revoke through and says it replaces a request its approvers can no longer approve", () => {
    expect(
      getPendingRevocationState({
        pendingRequest: undecidable,
        isRevoked: false,
        isRevocationApprovalRequired: true
      })
    ).toEqual({
      isPending: true,
      revokeBlockedReason: undefined,
      revokeReplacesRequestReason: REPLACEABLE_REVOCATION_REASON
    });
  });

  it("shows the request but lets Revoke through once no policy covers the certificate", () => {
    [decidable, undecidable].forEach((pendingRequest) => {
      expect(
        getPendingRevocationState({
          pendingRequest,
          isRevoked: false,
          isRevocationApprovalRequired: false
        })
      ).toEqual({
        isPending: true,
        revokeBlockedReason: undefined,
        revokeReplacesRequestReason: undefined
      });
    });
  });

  it("ignores a request left on a certificate that is already revoked", () => {
    [decidable, undecidable].forEach((pendingRequest) => {
      [true, false].forEach((isRevocationApprovalRequired) => {
        expect(
          getPendingRevocationState({
            pendingRequest,
            isRevoked: true,
            isRevocationApprovalRequired
          })
        ).toEqual({
          isPending: false,
          revokeBlockedReason: undefined,
          revokeReplacesRequestReason: undefined
        });
      });
    });
  });

  it("does nothing without a pending request", () => {
    expect(
      getPendingRevocationState({
        isRevoked: false,
        isRevocationApprovalRequired: true
      })
    ).toEqual({
      isPending: false,
      revokeBlockedReason: undefined,
      revokeReplacesRequestReason: undefined
    });
  });
});

const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
const deletedAt = "2026-10-20T14:38:27.000Z";

describe("getCertificateDisplayStatus", () => {
  it("reports a deleted certificate as deleted ahead of every other state", () => {
    expect(
      getCertificateDisplayStatus({ status: CertStatus.ACTIVE, notAfter: future, deletedAt }).status
    ).toBe(CertStatus.DELETED);
    expect(
      getCertificateDisplayStatus({ status: CertStatus.REVOKED, notAfter: future, deletedAt })
        .status
    ).toBe(CertStatus.DELETED);
    expect(
      getCertificateDisplayStatus({ status: CertStatus.ACTIVE, notAfter: past, deletedAt }).status
    ).toBe(CertStatus.DELETED);
    expect(
      getCertificateDisplayStatus({
        status: CertStatus.ACTIVE,
        notAfter: future,
        renewedByCertificateId: "next",
        deletedAt
      }).status
    ).toBe(CertStatus.DELETED);
  });

  it("keeps revoked > expired > renewed > active for certificates that were not deleted", () => {
    expect(getCertificateDisplayStatus({ status: CertStatus.REVOKED, notAfter: past }).status).toBe(
      CertStatus.REVOKED
    );
    expect(
      getCertificateDisplayStatus({
        status: CertStatus.ACTIVE,
        notAfter: past,
        renewedByCertificateId: "next"
      }).status
    ).toBe(CertStatus.EXPIRED);
    expect(
      getCertificateDisplayStatus({
        status: CertStatus.ACTIVE,
        notAfter: future,
        renewedByCertificateId: "next",
        deletedAt: null
      }).status
    ).toBe(CertStatus.RENEWED);
    expect(
      getCertificateDisplayStatus({ status: CertStatus.ACTIVE, notAfter: future }).status
    ).toBe(CertStatus.ACTIVE);
  });
});

describe("getCertificateDeletionWarning", () => {
  it("warns that an active certificate stays trusted unless it is revoked", () => {
    expect(
      getCertificateDeletionWarning(
        { status: CertStatus.ACTIVE, notAfter: future, hasPrivateKey: true },
        true
      )
    ).toContain("It stays trusted until");
  });

  it("tells the user to revoke first when the certificate cannot be revoked after deletion", () => {
    expect(
      getCertificateDeletionWarning({ status: CertStatus.ACTIVE, notAfter: future }, true, false)
    ).toContain("Infisical can't revoke it once deleted, so revoke it first");
  });

  it("does not offer revocation when the issuer cannot revoke", () => {
    const warning = getCertificateDeletionWarning(
      { status: CertStatus.ACTIVE, notAfter: future },
      false
    );
    expect(warning).toContain("It stays valid until");
    expect(warning).not.toContain("revoke");
  });

  it("does not claim a private key is deleted when none is held", () => {
    expect(
      getCertificateDeletionWarning({
        status: CertStatus.ACTIVE,
        notAfter: past,
        hasPrivateKey: false
      })
    ).toBe("This removes the certificate. This cannot be undone.");
  });

  it("says nothing about trust for a revoked or expired certificate", () => {
    expect(
      getCertificateDeletionWarning({ status: CertStatus.REVOKED, notAfter: future }, true)
    ).not.toContain("trusted");
    expect(
      getCertificateDeletionWarning({ status: CertStatus.ACTIVE, notAfter: past }, true)
    ).not.toContain("trusted");
  });
});

describe("canRevokeAfterDeletion", () => {
  it("refuses an ACME certificate, whose body the ACME server needs to revoke it", () => {
    expect(canRevokeAfterDeletion({ source: CertSource.Issued, profileId: "p" }, CaType.ACME)).toBe(
      false
    );
  });

  it("allows other external CAs", () => {
    expect(
      canRevokeAfterDeletion({ source: CertSource.Issued, profileId: "p" }, CaType.DIGICERT)
    ).toBe(true);
  });

  it("refuses when the CA's provider type is unknown, since it may be ACME", () => {
    expect(canRevokeAfterDeletion({ source: CertSource.Issued, profileId: "p" }, undefined)).toBe(
      false
    );
  });

  it("offers revocation for an internal issuer when the CA list is unavailable", () => {
    expect(
      canRevokeAfterDeletion(
        { source: CertSource.Issued, profileId: "p", caType: CertificateIssuerKind.Internal },
        undefined
      )
    ).toBe(true);
  });

  it("refuses an imported certificate with an internal issuer when the CA list is unavailable", () => {
    expect(
      canRevokeAfterDeletion(
        { source: CertSource.Imported, profileId: "p", caType: CertificateIssuerKind.Internal },
        undefined
      )
    ).toBe(false);
  });

  it("refuses an external issuer when the CA list is unavailable, since it may be ACME", () => {
    expect(
      canRevokeAfterDeletion(
        { source: CertSource.Issued, profileId: "p", caType: CertificateIssuerKind.External },
        undefined
      )
    ).toBe(false);
  });
});

describe("isRemovedFromSyncDestination", () => {
  it("is true only when Auto-Sync and removal are both on", () => {
    expect(
      isRemovedFromSyncDestination({
        isAutoSyncEnabled: true,
        syncOptions: { canRemoveCertificates: true }
      })
    ).toBe(true);
    expect(
      isRemovedFromSyncDestination({
        isAutoSyncEnabled: false,
        syncOptions: { canRemoveCertificates: true }
      })
    ).toBe(false);
    expect(
      isRemovedFromSyncDestination({
        isAutoSyncEnabled: true,
        syncOptions: { canRemoveCertificates: false }
      })
    ).toBe(false);
  });
});

describe("getCertificateDeletedBySummary", () => {
  it("names the actor that deleted the certificate", () => {
    expect(
      getCertificateDeletedBySummary({
        deletedByActorType: ActorType.USER,
        deletedByActorName: "John Smith"
      })
    ).toBe("John Smith");
  });

  it("falls back to the actor type when the actor no longer exists", () => {
    expect(
      getCertificateDeletedBySummary({
        deletedByActorType: ActorType.IDENTITY,
        deletedByActorName: null
      })
    ).toBe("A machine identity");
    expect(getCertificateDeletedBySummary({ deletedByActorType: ActorType.USER })).toBe("A user");
  });

  it("labels certificates deleted by the cleanup job", () => {
    expect(getCertificateDeletedBySummary({ deletedByActorType: ActorType.PLATFORM })).toBe(
      "Certificate cleanup"
    );
  });
});

describe("canRenewOnExistingKeyPair", () => {
  it("allows a certificate whose private key Infisical holds", () => {
    expect(canRenewOnExistingKeyPair({ hasPrivateKey: true })).toBe(true);
  });

  it("allows a certificate without its private key when it can renew from a stored CSR", () => {
    expect(canRenewOnExistingKeyPair({ hasPrivateKey: false, canRenewFromCsr: true })).toBe(true);
  });

  it("refuses a certificate without its private key that can't renew from a CSR", () => {
    expect(canRenewOnExistingKeyPair({ hasPrivateKey: false, canRenewFromCsr: false })).toBe(false);
    expect(canRenewOnExistingKeyPair({ hasPrivateKey: false })).toBe(false);
  });
});

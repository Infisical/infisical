import { describe, expect, it } from "vitest";

import {
  ApprovalPolicyType,
  CERTIFICATE_ACTION_POLICY_TYPES
} from "@app/hooks/api/approvalPolicies/types";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { CaType } from "@app/hooks/api/ca/enums";
import {
  CertificateChangeVia,
  CertificateIssuerKind,
  CertSource,
  CertStatus
} from "@app/hooks/api/certificates/enums";
import { CertificateDeletionStatus, TCertificate } from "@app/hooks/api/certificates/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import {
  canRenewOnExistingKeyPair,
  canRevokeAfterDeletion,
  CERTIFICATE_ACTION_APPROVALS,
  getApplicationCertificateAccess,
  getCertificateActionApproval,
  getCertificateActionMenuState,
  getCertificateChangeSummary,
  getRevokedAtNote,
  getCertificateDeletionTitle,
  getCertificateDeletionToast,
  getCertificateDeletionWarning,
  getCertificateDisplayStatus,
  getPendingRequestLink,
  getProviderReference,
  isRemovedFromSyncDestination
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
      hasDeletePermission: true,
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
      hasDeletePermission: false,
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

  describe("delete", () => {
    const operator = abilityAllowing(
      "read",
      "list",
      "create",
      "edit",
      "request-revocation",
      "request-deletion"
    );

    it("lets an operator request a deletion when a deletion policy covers the certificate", () => {
      const access = getApplicationCertificateAccess({
        applicationName,
        permission: operator,
        isDeletionApprovalRequired: true
      });

      expect(access.canDelete).toBe(true);
      expect(access.hasDeletePermission).toBe(false);
      expect(access.canRevoke).toBe(false);
      expect(access.deleteBlockedReason).toBeUndefined();
    });

    it("blocks an operator when no deletion policy covers the certificate", () => {
      const access = getApplicationCertificateAccess({
        applicationName,
        permission: operator,
        isRevocationApprovalRequired: true
      });

      expect(access.canDelete).toBe(false);
      expect(access.canRevoke).toBe(true);
      expect(access.deleteBlockedReason).toBe(
        "You need the Admin role on payments to delete this certificate."
      );
    });

    it("blocks a member who can't request a deletion, even when a policy covers the certificate", () => {
      const access = getApplicationCertificateAccess({
        applicationName,
        permission: abilityAllowing("read", "list"),
        isDeletionApprovalRequired: true
      });

      expect(access.canDelete).toBe(false);
      expect(access.deleteBlockedReason).toBe(
        "You need the Operator or Admin role on payments to delete this certificate."
      );
    });

    it("lets an admin delete whether or not a policy covers the certificate", () => {
      [true, false].forEach((isDeletionApprovalRequired) => {
        const access = getApplicationCertificateAccess({
          applicationName,
          permission: abilityAllowing("read", "list", "delete"),
          isDeletionApprovalRequired
        });

        expect(access.canDelete).toBe(true);
        expect(access.hasDeletePermission).toBe(true);
        expect(access.deleteBlockedReason).toBeUndefined();
      });
    });
  });
});

describe("getPendingRequestLink", () => {
  it.each(CERTIFICATE_ACTION_POLICY_TYPES)(
    "opens a %s request from the Approval Requests inbox, not the legacy Approvals page",
    (policyType) => {
      const link = getPendingRequestLink(
        { id: "project-1", orgId: "org-1", type: ProjectType.CertificateManager },
        policyType,
        "request-1"
      );

      expect(link).toMatchObject({ params: { _splat: "approvals/request-1" } });
      expect(link.search).toEqual({ policyType, from: "root-requests" });
    }
  );
});

describe.each([
  {
    policyType: ApprovalPolicyType.CertRevocation,
    pendingLabel: "Revocation Pending",
    doneCertificate: { status: CertStatus.REVOKED, profileName: "web" }
  },
  {
    policyType: ApprovalPolicyType.CertDeletion,
    pendingLabel: "Deletion Pending",
    doneCertificate: {
      status: CertStatus.ACTIVE,
      deletedAt: "2026-11-01T09:00:00.000Z",
      profileName: "web"
    }
  }
] as const)(
  "getCertificateActionApproval for $policyType",
  ({ policyType, pendingLabel, doneCertificate }) => {
    const { pendingReason, replaceableReason } = CERTIFICATE_ACTION_APPROVALS[policyType];
    const certificate = { status: CertStatus.ACTIVE, profileName: "web" };
    const coveringProfiles = new Set(["web"]);
    const decidable = { approversCanNoLongerApprove: false };
    const undecidable = { approversCanNoLongerApprove: true };

    it("blocks the action while a policy covers the certificate's profile", () => {
      expect(
        getCertificateActionApproval({
          policyType,
          certificate,
          pendingRequest: decidable,
          policyProfileNames: coveringProfiles
        })
      ).toEqual({
        isApprovalRequired: true,
        isPending: true,
        showsPendingNote: true,
        pendingLabel,
        blockedReason: pendingReason,
        replacesRequestReason: undefined
      });
    });

    it("lets the action through and says it replaces a request its approvers can no longer approve", () => {
      expect(
        getCertificateActionApproval({
          policyType,
          certificate,
          pendingRequest: undecidable,
          policyProfileNames: coveringProfiles
        })
      ).toMatchObject({
        isPending: true,
        blockedReason: undefined,
        replacesRequestReason: replaceableReason
      });
    });

    it("shows the request but lets the action through once no policy covers the certificate", () => {
      [new Set(["api"]), undefined].forEach((policyProfileNames) => {
        [decidable, undecidable].forEach((pendingRequest) => {
          expect(
            getCertificateActionApproval({
              policyType,
              certificate,
              pendingRequest,
              policyProfileNames
            })
          ).toMatchObject({
            isApprovalRequired: false,
            isPending: true,
            blockedReason: undefined,
            replacesRequestReason: undefined
          });
        });
      });
    });

    it.each([
      ["a policy covers the certificate", coveringProfiles, true],
      ["coverage isn't known yet", undefined, true],
      ["no policy covers the certificate", new Set(["api"]), false]
    ])("shows the pending note when %s", (_label, policyProfileNames, showsPendingNote) => {
      expect(
        getCertificateActionApproval({
          policyType,
          certificate,
          pendingRequest: decidable,
          policyProfileNames
        })
      ).toMatchObject({ isPending: true, showsPendingNote });
    });

    it("doesn't require approval for a certificate without a profile", () => {
      expect(
        getCertificateActionApproval({
          policyType,
          certificate: { status: CertStatus.ACTIVE, profileName: null },
          policyProfileNames: coveringProfiles
        }).isApprovalRequired
      ).toBe(false);
    });

    it("ignores a request left on a certificate the action already happened to", () => {
      [decidable, undecidable].forEach((pendingRequest) => {
        expect(
          getCertificateActionApproval({
            policyType,
            certificate: doneCertificate,
            pendingRequest,
            policyProfileNames: coveringProfiles
          })
        ).toMatchObject({
          isPending: false,
          blockedReason: undefined,
          replacesRequestReason: undefined
        });
      });
    });

    it("does nothing without a pending request", () => {
      expect(
        getCertificateActionApproval({
          policyType,
          certificate,
          policyProfileNames: coveringProfiles
        })
      ).toMatchObject({
        isApprovalRequired: true,
        isPending: false,
        blockedReason: undefined,
        replacesRequestReason: undefined
      });
    });
  }
);

describe("getCertificateActionApproval across actions", () => {
  it("keeps showing a pending deletion on a certificate that was revoked", () => {
    expect(
      getCertificateActionApproval({
        policyType: ApprovalPolicyType.CertDeletion,
        certificate: { status: CertStatus.REVOKED, profileName: "web" },
        pendingRequest: { approversCanNoLongerApprove: false },
        policyProfileNames: new Set(["web"])
      }).isPending
    ).toBe(true);
  });
});

describe("getCertificateActionMenuState", () => {
  const applicationName = "payments";
  const operator = abilityAllowing("read", "list", "create", "edit", "request-deletion");
  const certificate = { status: CertStatus.ACTIVE, profileName: "web" };
  const deletionPolicyProfiles = new Set(["web"]);

  const deleteMenuFor = (pendingRequest?: { approversCanNoLongerApprove: boolean }) => {
    const approval = getCertificateActionApproval({
      policyType: ApprovalPolicyType.CertDeletion,
      certificate,
      pendingRequest,
      policyProfileNames: deletionPolicyProfiles
    });
    const access = getApplicationCertificateAccess({
      applicationName,
      permission: operator,
      isDeletionApprovalRequired: approval.isApprovalRequired
    });
    return getCertificateActionMenuState({
      canAct: access.canDelete,
      approval,
      accessBlockedReason: access.deleteBlockedReason
    });
  };

  it("offers Delete to an operator who can only request a deletion of a covered certificate", () => {
    expect(deleteMenuFor()).toEqual({
      isDisabled: false,
      isDisabledFocusable: false,
      reason: undefined
    });
  });

  it("blocks Delete while a deletion of the certificate is waiting for approval", () => {
    expect(deleteMenuFor({ approversCanNoLongerApprove: false })).toEqual({
      isDisabled: true,
      isDisabledFocusable: true,
      reason: CERTIFICATE_ACTION_APPROVALS[ApprovalPolicyType.CertDeletion].pendingReason
    });
  });

  it("offers Delete again when the pending request's approvers can no longer approve it", () => {
    expect(deleteMenuFor({ approversCanNoLongerApprove: true })).toEqual({
      isDisabled: false,
      isDisabledFocusable: false,
      reason: CERTIFICATE_ACTION_APPROVALS[ApprovalPolicyType.CertDeletion].replaceableReason
    });
  });

  it("names the missing role when the user can't take the action", () => {
    const access = getApplicationCertificateAccess({
      applicationName,
      permission: abilityAllowing("read", "list")
    });
    const approval = getCertificateActionApproval({
      policyType: ApprovalPolicyType.CertDeletion,
      certificate
    });

    expect(
      getCertificateActionMenuState({
        canAct: access.canDelete,
        approval,
        accessBlockedReason: access.deleteBlockedReason
      })
    ).toEqual({
      isDisabled: true,
      isDisabledFocusable: true,
      reason: "You need the Admin role on payments to delete this certificate."
    });
  });

  it("blocks the action with the reason it can't happen, even for a user who could act", () => {
    const unavailableReason =
      "Google Cloud CA Service can't revoke certificates issued from a DevOps tier pool";

    expect(
      getCertificateActionMenuState({
        canAct: true,
        approval: getCertificateActionApproval({
          policyType: ApprovalPolicyType.CertRevocation,
          certificate
        }),
        unavailableReason
      })
    ).toEqual({ isDisabled: true, isDisabledFocusable: true, reason: unavailableReason });
  });
});

describe("getCertificateDeletionToast", () => {
  it("says a held deletion hasn't happened yet", () => {
    expect(
      getCertificateDeletionToast({
        message: "",
        status: CertificateDeletionStatus.PendingApproval,
        serialNumber: "01",
        approvalRequestId: "request-1"
      })
    ).toBe("Deletion requested. The certificate isn't deleted until the request is approved.");
  });

  it("confirms a deletion that happened", () => {
    expect(getCertificateDeletionToast({ certificate: {} as TCertificate })).toBe(
      "Successfully deleted certificate"
    );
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

describe("getCertificateDeletionTitle", () => {
  const serialNumber = "4f1a9c2be07d";

  it("names a certificate with only alternative names by them", () => {
    expect(
      getCertificateDeletionTitle({ commonName: "", altNames: "api.example.com", serialNumber })
    ).toBe("Delete Certificate api.example.com?");
  });

  it("names a certificate by its common name", () => {
    expect(getCertificateDeletionTitle({ commonName: "web.example.com", serialNumber })).toBe(
      "Delete Certificate web.example.com?"
    );
  });

  it("falls back to the friendly name, then the serial number", () => {
    expect(
      getCertificateDeletionTitle({ commonName: "", friendlyName: "payments api", serialNumber })
    ).toBe("Delete Certificate payments api?");
    expect(getCertificateDeletionTitle({ commonName: "", serialNumber })).toBe(
      "Delete Certificate 4F1A9C2BE07D?"
    );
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

  it("describes the removal as what happens once the request is approved when approval is required", () => {
    expect(
      getCertificateDeletionWarning(
        { status: CertStatus.ACTIVE, notAfter: past, hasPrivateKey: true },
        true,
        true,
        true
      )
    ).toBe(
      "Confirming creates an approval request. Once it's approved, this removes the certificate and its private key, which can't be undone."
    );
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

describe("getCertificateChangeSummary", () => {
  it("names the user or machine identity, says which it is, and the client it used", () => {
    expect(
      getCertificateChangeSummary({
        actorType: ActorType.IDENTITY,
        actorId: "identity-1",
        actorName: "terraform-ci",
        via: CertificateChangeVia.Terraform
      })
    ).toEqual({
      actor: "terraform-ci",
      actorKind: "machine-identity",
      actorId: "identity-1",
      detail: "via Terraform"
    });
    expect(
      getCertificateChangeSummary({
        actorType: ActorType.USER,
        actorName: "John Smith",
        via: CertificateChangeVia.ApprovalRequest
      })
    ).toEqual({ actor: "John Smith", actorKind: "user", detail: "via approval request" });
  });

  it("falls back to the actor type when no name was recorded, with no client line when none was", () => {
    expect(getCertificateChangeSummary({ actorType: ActorType.IDENTITY, actorName: null })).toEqual(
      {
        actor: "A machine identity",
        actorKind: "machine-identity"
      }
    );
    expect(getCertificateChangeSummary({ actorType: ActorType.USER })).toEqual({
      actor: "A user",
      actorKind: "user"
    });
  });

  it("names what Infisical or an enrollment client did on its own", () => {
    expect(
      getCertificateChangeSummary({
        actorType: ActorType.PLATFORM,
        via: CertificateChangeVia.AutoRenewal
      })
    ).toEqual({ actor: "Auto-renewal" });
    expect(getCertificateChangeSummary({ via: CertificateChangeVia.Est })).toEqual({
      actor: "EST client"
    });
    expect(
      getCertificateChangeSummary({
        actorType: ActorType.PLATFORM,
        via: CertificateChangeVia.CertificateAuthority
      })
    ).toEqual({ actor: "Certificate authority", detail: "Revoked outside Infisical" });
  });

  it("labels certificates the cleanup job deleted before deletions recorded how", () => {
    expect(getCertificateChangeSummary({ actorType: ActorType.PLATFORM })).toEqual({
      actor: "Certificate cleanup"
    });
  });

  it("returns nothing for a change that wasn't recorded", () => {
    expect(getCertificateChangeSummary({ actorType: null, actorName: null, via: null })).toBeNull();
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

describe("getRevokedAtNote", () => {
  it("says a revocation the certificate authority made may be dated later than it happened", () => {
    expect(getRevokedAtNote(CertificateChangeVia.CertificateAuthority)).toBe(
      "May be later than the actual revocation. This certificate was revoked at the certificate authority, outside Infisical. Unless the certificate authority reported the exact time, this is when Infisical found the revocation."
    );
  });

  it("adds nothing for a revocation made through Infisical", () => {
    expect(getRevokedAtNote(CertificateChangeVia.Ui)).toBeNull();
    expect(getRevokedAtNote(null)).toBeNull();
  });
});

describe("getProviderReference", () => {
  it("shows a Google Cloud CA Service certificate's resource name exactly as stored, with copy", () => {
    const certificateName =
      "projects/480475128083/locations/us-central1/caPools/infisical-enterprise/certificates/infisical-a654715a-0000-4000-8000-000000000000";

    expect(getProviderReference({ type: CaType.GCP_CAS, certificateName })).toEqual({
      caType: CaType.GCP_CAS,
      provider: "Google Cloud CA Service",
      references: [
        {
          label: "Certificate Resource Name",
          value: certificateName,
          copyLabel: "Copy certificate resource name"
        }
      ]
    });
  });

  it("shows nothing when the certificate has no stored reference", () => {
    expect(getProviderReference(null)).toBeNull();
    expect(getProviderReference(undefined)).toBeNull();
  });

  it("keeps the other providers' references without copy", () => {
    expect(
      getProviderReference({ type: CaType.DIGICERT, orderId: 12, certificateId: 34 })?.references
    ).toEqual([
      { label: "DigiCert Order ID", value: "12" },
      { label: "DigiCert Certificate ID", value: "34" }
    ]);
    expect(
      getProviderReference({ type: CaType.GODADDY, certificateId: "gd-1" })?.references
    ).toEqual([{ label: "Certificate ID", value: "gd-1" }]);
  });
});

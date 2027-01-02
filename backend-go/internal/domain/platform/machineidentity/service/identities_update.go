package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// IdentityAlerts removes the alerts bound to an identity, in the transaction that deletes it.
type IdentityAlerts interface {
	DeleteForIdentityIn(ctx context.Context, tx *pgtx.Tx, identityID string) error
}

type UpdateIdentityInput struct {
	Name                *string
	Role                *string
	HasDeleteProtection *bool
	// Metadata replaces the stored entries when it is not nil.
	Metadata []MetadataEntry
}

// Update renames or protects an identity of the actor's org, replaces its metadata and changes its org role.
// An identity a parent org owns only gets the role.
func (s *Identities) Update(ctx context.Context, actor *auth.Identity, identityID string, in UpdateIdentityInput) (*IdentityDetails, error) {
	orgID := actor.OrgID.String()
	if err := s.requireOrgMembership(ctx, actor, identityID, IdentityActionEdit); err != nil {
		return nil, err
	}
	// The v1 API reads an empty name or role as absent.
	changesRole := in.Role != nil && *in.Role != ""
	renames := in.Name != nil && *in.Name != ""
	var customRoleID *string
	if changesRole {
		var err error
		if customRoleID, err = s.deps.Roles.ResolveOrgRole(ctx, orgID, *in.Role); err != nil {
			return nil, err
		}
		if customRoleID != nil && !s.deps.Roles.CustomRolesAllowed(ctx, orgID) {
			return nil, errutil.BadRequest(customRoleNeedsRBACMessage)
		}
		if err := s.deps.Access.AssertOutranks(ctx, actor, identityID, IdentityActionGrantPrivileges, "Failed to change the roles of a more privileged identity"); err != nil {
			return nil, err
		}
		if err := s.deps.Roles.AssertCanGrant(ctx, actor, *in.Role, "Failed to update identity"); err != nil {
			return nil, err
		}
	}
	if err := assertMayModifyInstanceAdmin(ctx, s.deps.Admins, actor, identityID); err != nil {
		return nil, err
	}
	identity, err := s.deps.Identities.FindByIDOnPrimary(ctx, identityID)
	if err != nil {
		return nil, err
	}
	if identity == nil {
		return nil, identityIDNotFound(identityID)
	}
	if changesRole {
		if err := s.deps.Roles.AssertCanManageIdentityOf(ctx, actor, identity.OrgID()); err != nil {
			return nil, err
		}
	}
	if err := identity.AssertNotProjectManaged(); err != nil {
		return nil, err
	}
	if renames {
		if err := identity.AssertCanBeRenamedTo(*in.Name); err != nil {
			return nil, err
		}
	}
	owned := identity.IsOwnedBy(orgID)
	// `hasDeleteProtection: false` alone changes nothing: the v1 API only acts on it next to a name or when true.
	changed := owned && (renames || (in.HasDeleteProtection != nil && *in.HasDeleteProtection))
	if changed {
		now := s.deps.Now()
		if in.Name != nil {
			if err := identity.Rename(*in.Name, now); err != nil {
				return nil, err
			}
		}
		if in.HasDeleteProtection != nil {
			identity.SetDeleteProtection(*in.HasDeleteProtection, now)
		}
	}
	var changeRole func(ctx context.Context, tx *pgtx.Tx) error
	if changesRole {
		changeRole = func(ctx context.Context, tx *pgtx.Tx) error {
			return s.deps.MembershipWriter.ChangeOrgRoleIn(ctx, tx, orgID, identity.ID(), *in.Role, customRoleID)
		}
	}
	var metadata []MetadataEntry
	if owned {
		metadata = in.Metadata
	}
	return s.saveEdits(ctx, identity, changed, metadata, changeRole)
}

// saveEdits stores an edited identity and, when metadata is not nil, replaces its metadata, in one
// transaction with alsoInTx. It returns the identity as stored: the table's trigger moves updatedAt.
func (s *Identities) saveEdits(
	ctx context.Context, identity *models.Identity, changed bool, metadata []MetadataEntry,
	alsoInTx func(ctx context.Context, tx *pgtx.Tx) error,
) (*IdentityDetails, error) {
	saved, storedMetadata := identity, []IdentityMetadata{}
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if changed {
			if err := st.Identities.Update(ctx, identity); err != nil {
				return err
			}
			stored, err := st.Identities.FindByIDOnPrimary(ctx, identity.ID())
			if err != nil {
				return err
			}
			if stored == nil {
				return errutil.NotFound("The identity was deleted by another request while this one was in progress.")
			}
			saved = stored
		}
		if alsoInTx != nil {
			if err := alsoInTx(ctx, tx); err != nil {
				return err
			}
		}
		if metadata == nil {
			return nil
		}
		var err error
		storedMetadata, err = s.deps.MembershipWriter.ReplaceMetadataIn(ctx, tx, identity.OrgID(), identity.ID(), metadata)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &IdentityDetails{Identity: saved, Metadata: storedMetadata}, nil
}

// Delete removes an identity the actor's org owns and refuses its tokens. An identity linked from a
// parent org is removed from the org by Access Control, which is not ported.
func (s *Identities) Delete(ctx context.Context, actor *auth.Identity, identityID string) (*models.Identity, error) {
	orgID := actor.OrgID.String()
	found, err := s.deps.Identities.FindByID(ctx, identityID)
	if err != nil {
		return nil, err
	}
	membership, err := s.deps.Memberships.FindEffectiveOrgMembership(ctx, identityID, orgID)
	if err != nil {
		return nil, err
	}
	if membership == nil || found == nil {
		return nil, identityIDNotFound(identityID)
	}
	if err := s.deps.Access.AssertOrgAccess(ctx, actor, IdentityActionDelete); err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertOutranks(ctx, actor, identityID, IdentityActionDelete, "Failed to remove a more privileged identity from the organization"); err != nil {
		return nil, err
	}
	if err := assertMayModifyInstanceAdmin(ctx, s.deps.Admins, actor, identityID); err != nil {
		return nil, err
	}
	if !found.IsOwnedBy(orgID) {
		if err := found.AssertNotProjectManaged(); err != nil {
			return nil, err
		}
		return nil, errutil.NotImplemented("Removing an identity linked from a parent organization is not available yet")
	}
	identity := found
	if err := identity.AssertNotProjectManaged(); err != nil {
		return nil, err
	}
	if err := identity.AssertDeletable(""); err != nil {
		return nil, err
	}
	if err := s.deleteWithTokens(ctx, identity, orgID, nil); err != nil {
		return nil, err
	}
	return identity, nil
}

// deleteWithTokens deletes the identity, refuses its tokens and recounts the meters of orgID. guard, when
// set, runs first in the same transaction.
func (s *Identities) deleteWithTokens(ctx context.Context, identity *models.Identity, orgID string, guard func(context.Context, *pgtx.Tx) error) error {
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if guard != nil {
			if err := guard(ctx, tx); err != nil {
				return err
			}
		}
		if err := s.deps.AccessTokens.InsertIdentityRevocation(ctx, st.Revocations, identity.ID()); err != nil {
			return err
		}
		if err := s.deps.Alerts.DeleteForIdentityIn(ctx, tx, identity.ID()); err != nil {
			return err
		}
		_, err := st.Identities.DeleteByID(ctx, identity.ID())
		return err
	})
	if err != nil {
		return err
	}
	s.deps.AccessTokens.BumpRevocationVersion(ctx, identity.ID())
	// The delete cascades the identity's org, project and group memberships, which the products' meters count.
	s.deps.Seats.SyncAll(ctx, orgID)
	return nil
}

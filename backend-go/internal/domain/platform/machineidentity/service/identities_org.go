package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const orgDeleteProtectedMessage = "Cannot delete identity while delete protection is enabled"

// The /organization/identities routes reach only identities the actor's org owns, never a project's,
// and answer "not found" for any other.
func ownedIdentityNotFound(identityID string) error {
	return errutil.NotFound("Identity with id %s not found", identityID)
}

func (s *Identities) requireOrgOwned(ctx context.Context, actor *auth.Identity, identityID string, onPrimary bool) (*models.Identity, error) {
	find := s.deps.Identities.FindByID
	if onPrimary {
		find = s.deps.Identities.FindByIDOnPrimary
	}
	identity, err := find(ctx, identityID)
	if err != nil {
		return nil, err
	}
	if identity == nil || !identity.IsOwnedBy(actor.OrgID.String()) || identity.IsProjectManaged() {
		return nil, ownedIdentityNotFound(identityID)
	}
	return identity, nil
}

type CreateOwnedInput struct {
	Name                string
	HasDeleteProtection bool
	IsDisabled          bool
	Metadata            []MetadataEntry
}

// CreateOwned adds an identity to the actor's org. It starts with no access there.
func (s *Identities) CreateOwned(ctx context.Context, actor *auth.Identity, in CreateOwnedInput) (*IdentityDetails, error) {
	if err := s.deps.Access.AssertOrgAccess(ctx, actor, IdentityActionCreate); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	if err := s.deps.Seats.AssertRoom(ctx, orgID); err != nil {
		return nil, err
	}
	identity, err := models.NewIdentity(models.NewIdentityInput{
		Name: in.Name, OrgID: orgID, HasDeleteProtection: in.HasDeleteProtection, IsDisabled: in.IsDisabled,
	}, s.deps.Now())
	if err != nil {
		return nil, err
	}
	metadata := []IdentityMetadata{}
	var stored *models.Identity
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Identities.Insert(ctx, identity); err != nil {
			return err
		}
		if err := s.deps.MembershipWriter.AddOrgMemberIn(ctx, tx, orgID, identity.ID(), noAccessRole, nil); err != nil {
			return err
		}
		if len(in.Metadata) > 0 {
			var err error
			if metadata, err = s.deps.MembershipWriter.ReplaceMetadataIn(ctx, tx, orgID, identity.ID(), in.Metadata); err != nil {
				return err
			}
		}
		stored, err = st.Identities.FindByIDOnPrimary(ctx, identity.ID())
		if err == nil && stored == nil {
			err = errutil.NotFound("The identity was deleted by another request while this one was in progress.")
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	s.deps.Seats.Sync(ctx, orgID)
	return &IdentityDetails{Identity: stored, Metadata: metadata}, nil
}

type UpdateOwnedInput struct {
	Name                *string
	HasDeleteProtection *bool
	// Metadata replaces the stored entries when not nil.
	Metadata []MetadataEntry
}

func (s *Identities) UpdateOwned(ctx context.Context, actor *auth.Identity, identityID string, in UpdateOwnedInput) (*IdentityDetails, error) {
	if err := s.deps.Access.AssertOrgAccess(ctx, actor, IdentityActionEdit); err != nil {
		return nil, err
	}
	identity, err := s.requireOrgOwned(ctx, actor, identityID, true)
	if err != nil {
		return nil, err
	}
	if err := assertMayModifyInstanceAdmin(ctx, s.deps.Admins, actor, identity.ID()); err != nil {
		return nil, err
	}
	now := s.deps.Now()
	if in.Name != nil {
		if err := identity.AssertCanBeRenamedTo(*in.Name); err != nil {
			return nil, err
		}
		if err := identity.Rename(*in.Name, now); err != nil {
			return nil, err
		}
	}
	if in.HasDeleteProtection != nil {
		identity.SetDeleteProtection(*in.HasDeleteProtection, now)
	}
	changed := in.Name != nil || in.HasDeleteProtection != nil
	return s.saveEdits(ctx, identity, changed, in.Metadata, nil)
}

func (s *Identities) DeleteOwned(ctx context.Context, actor *auth.Identity, identityID string) (*models.Identity, error) {
	if err := s.deps.Access.AssertOrgAccess(ctx, actor, IdentityActionDelete); err != nil {
		return nil, err
	}
	err := s.deps.Access.AssertOutranks(ctx, actor, identityID, IdentityActionDelete, "Failed to remove a more privileged identity from the organization")
	if err != nil {
		return nil, err
	}
	identity, err := s.requireOrgOwned(ctx, actor, identityID, false)
	if err != nil {
		return nil, err
	}
	if err := assertMayModifyInstanceAdmin(ctx, s.deps.Admins, actor, identity.ID()); err != nil {
		return nil, err
	}
	if err := identity.AssertDeletable(orgDeleteProtectedMessage); err != nil {
		return nil, err
	}
	if err := s.deleteWithTokens(ctx, identity, actor.OrgID.String()); err != nil {
		return nil, err
	}
	return identity, nil
}

// OwnedIdentity is an identity with its configured auth methods and metadata.
type OwnedIdentity struct {
	Identity    *models.Identity
	AuthMethods []auth.IdentityAuthMethod
	Metadata    []IdentityMetadata
}

func (s *Identities) GetOwned(ctx context.Context, actor *auth.Identity, identityID string) (*OwnedIdentity, error) {
	if err := s.deps.Access.AssertOrgAccess(ctx, actor, IdentityActionRead); err != nil {
		return nil, err
	}
	identity, err := s.requireOrgOwned(ctx, actor, identityID, false)
	if err != nil {
		return nil, err
	}
	methods, err := s.deps.Identities.ListAuthMethods(ctx, identity.ID())
	if err != nil {
		return nil, err
	}
	metadata, err := s.deps.Metadata.ListMetadata(ctx, []string{identity.ID()})
	if err != nil {
		return nil, err
	}
	return &OwnedIdentity{Identity: identity, AuthMethods: methods, Metadata: metadata[identity.ID()]}, nil
}

type ListOwnedInput struct {
	Search        string
	Limit, Offset int
}

// ListOwned pages through the identities the actor's org owns, with the number that match.
func (s *Identities) ListOwned(ctx context.Context, actor *auth.Identity, in ListOwnedInput) ([]IdentityDetails, int, error) {
	if err := s.deps.Access.AssertOrgAccess(ctx, actor, IdentityActionRead); err != nil {
		return nil, 0, err
	}
	identities, total, err := s.deps.Identities.ListOwned(ctx, store.OwnedFilter{
		OrgID: actor.OrgID.String(), Search: in.Search, Limit: in.Limit, Offset: in.Offset,
	})
	if err != nil {
		return nil, 0, err
	}
	ids := make([]string, len(identities))
	for i, identity := range identities {
		ids[i] = identity.ID()
	}
	metadata, err := s.deps.Metadata.ListMetadata(ctx, ids)
	if err != nil {
		return nil, 0, err
	}
	out := make([]IdentityDetails, len(identities))
	for i, identity := range identities {
		out[i] = IdentityDetails{Identity: identity, Metadata: metadata[identity.ID()]}
	}
	return out, total, nil
}

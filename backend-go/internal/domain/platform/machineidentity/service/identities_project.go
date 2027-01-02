package service

import (
	"context"
	"strings"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectIdentitySubject = "identity"

// ProjectIdentityAccess answers what the actor may do to the identities a project manages.
type ProjectIdentityAccess interface {
	// Permission returns the actor's permission in the project.
	Permission(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error)
	// AssertOutranks refuses with the message unless the actor holds every permission the identity's project roles grant.
	AssertOutranks(ctx context.Context, actor *auth.Identity, projectID, identityID string, action IdentityAction, message string) error
}

// LockedAuthMethods lists the auth methods of an identity that have a credential locked out.
type LockedAuthMethods interface {
	ListLockedAuthMethods(ctx context.Context, identityID string) ([]string, error)
}

// assertProjectAccess checks the action on identities of the project, on the one identity when identityID is set.
func (s *Identities) assertProjectAccess(ctx context.Context, actor *auth.Identity, projectID, identityID string, action IdentityAction) (*casl.Ability, error) {
	permission, err := s.deps.ProjectAccess.Permission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	var fields map[string]any
	if identityID != "" {
		fields = map[string]any{"identityId": identityID}
	}
	return permission, permission.Assert(string(action), projectIdentitySubject, fields)
}

// requireProjectManaged returns the identity when the actor's org owns it and the project manages it.
func (s *Identities) requireProjectManaged(ctx context.Context, actor *auth.Identity, projectID, identityID string, onPrimary bool) (*models.Identity, error) {
	find := s.deps.Identities.FindByID
	if onPrimary {
		find = s.deps.Identities.FindByIDOnPrimary
	}
	identity, err := find(ctx, identityID)
	if err != nil {
		return nil, err
	}
	if identity == nil || !identity.IsOwnedBy(actor.OrgID.String()) || !identity.IsManagedBy(projectID) {
		return nil, ownedIdentityNotFound(identityID)
	}
	return identity, nil
}

// CreateManaged needs Access Control's project membership writes, which are not ported.
func (s *Identities) CreateManaged(ctx context.Context, actor *auth.Identity, projectID string) error {
	if _, err := s.assertProjectAccess(ctx, actor, projectID, "", IdentityActionCreate); err != nil {
		return err
	}
	return errutil.NotImplemented("Creating a machine identity in a project is not available yet")
}

func (s *Identities) UpdateManaged(ctx context.Context, actor *auth.Identity, projectID, identityID string, in UpdateOwnedInput) (*IdentityDetails, error) {
	if _, err := s.assertProjectAccess(ctx, actor, projectID, identityID, IdentityActionEdit); err != nil {
		return nil, err
	}
	identity, err := s.requireProjectManaged(ctx, actor, projectID, identityID, true)
	if err != nil {
		return nil, err
	}
	return s.applyEdits(ctx, actor, identity, in)
}

// applyEdits is the edit the organization and project routes share once the identity is found.
func (s *Identities) applyEdits(ctx context.Context, actor *auth.Identity, identity *models.Identity, in UpdateOwnedInput) (*IdentityDetails, error) {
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

// SetManagedDisabled disables or enables an identity the project manages.
func (s *Identities) SetManagedDisabled(ctx context.Context, actor *auth.Identity, projectID, identityID string, disabled bool) (*models.Identity, error) {
	if _, err := s.assertProjectAccess(ctx, actor, projectID, identityID, IdentityActionEdit); err != nil {
		return nil, err
	}
	identity, err := s.requireProjectManaged(ctx, actor, projectID, identityID, true)
	if err != nil {
		return nil, err
	}
	if err := assertMayModifyInstanceAdmin(ctx, s.deps.Admins, actor, identityID); err != nil {
		return nil, err
	}
	if disabled && actor.Actor == auth.ActorTypeIdentity && strings.EqualFold(actor.ActorID.String(), identityID) {
		return nil, errutil.BadRequest(disableSelfMessage)
	}
	if err := s.deps.ProjectAccess.AssertOutranks(ctx, actor, projectID, identityID, IdentityActionEdit, disableMorePrivilegedMessage); err != nil {
		return nil, err
	}
	return s.saveDisabled(ctx, identity, disabled)
}

// saveDisabled stores the flag and, in the same transaction, the marker that refuses the identity's tokens.
func (s *Identities) saveDisabled(ctx context.Context, identity *models.Identity, disabled bool) (*models.Identity, error) {
	if identity.IsDisabled() == disabled {
		return identity, nil
	}
	if disabled {
		identity.Disable(s.deps.Now())
	} else {
		identity.Enable(s.deps.Now())
	}
	var saved *models.Identity
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Identities.Update(ctx, identity); err != nil {
			return err
		}
		var err error
		if disabled {
			err = s.deps.AccessTokens.InsertIdentityDisabledRevocation(ctx, st.Revocations, identity.ID())
		} else {
			err = s.deps.AccessTokens.RemoveIdentityDisabledRevocations(ctx, st.Revocations, identity.ID())
		}
		if err != nil {
			return err
		}
		// The table's trigger moves updatedAt, so return what was stored.
		saved, err = st.Identities.FindByIDOnPrimary(ctx, identity.ID())
		if err == nil && saved == nil {
			err = errutil.NotFound("The identity was deleted by another request while this one was in progress.")
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	s.deps.AccessTokens.BumpRevocationVersion(ctx, identity.ID())
	return saved, nil
}

// DeleteManaged runs the checks in the order clients see them, then stops: removing the identity's
// project membership under the last-admin rule belongs to Access Control, which is not ported.
func (s *Identities) DeleteManaged(ctx context.Context, actor *auth.Identity, projectID, identityID string) error {
	if _, err := s.assertProjectAccess(ctx, actor, projectID, identityID, IdentityActionDelete); err != nil {
		return err
	}
	err := s.deps.ProjectAccess.AssertOutranks(ctx, actor, projectID, identityID, IdentityActionDelete, "Failed to remove a more privileged identity from the project")
	if err != nil {
		return err
	}
	identity, err := s.requireProjectManaged(ctx, actor, projectID, identityID, false)
	if err != nil {
		return err
	}
	if err := assertMayModifyInstanceAdmin(ctx, s.deps.Admins, actor, identityID); err != nil {
		return err
	}
	if err := identity.AssertDeletable(orgDeleteProtectedMessage); err != nil {
		return err
	}
	return errutil.NotImplemented("Deleting a machine identity from a project is not available yet")
}

func (s *Identities) GetManaged(ctx context.Context, actor *auth.Identity, projectID, identityID string) (*OwnedIdentity, error) {
	if _, err := s.assertProjectAccess(ctx, actor, projectID, identityID, IdentityActionRead); err != nil {
		return nil, err
	}
	identity, err := s.requireProjectManaged(ctx, actor, projectID, identityID, false)
	if err != nil {
		return nil, err
	}
	found, err := s.withAuthMethodsAndMetadata(ctx, identity)
	if err != nil {
		return nil, err
	}
	found.LockedAuthMethods, err = s.deps.Lockouts.ListLockedAuthMethods(ctx, identity.ID())
	return found, err
}

func (s *Identities) withAuthMethodsAndMetadata(ctx context.Context, identity *models.Identity) (*OwnedIdentity, error) {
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

// ListManaged pages through the identities the project manages. The total counts every match; the
// page leaves out the identities the actor may not read.
func (s *Identities) ListManaged(ctx context.Context, actor *auth.Identity, projectID string, in ListOwnedInput) ([]IdentityDetails, int, error) {
	permission, err := s.assertProjectAccess(ctx, actor, projectID, "", IdentityActionRead)
	if err != nil {
		return nil, 0, err
	}
	identities, total, err := s.deps.Identities.ListOwned(ctx, store.OwnedFilter{
		OrgID: actor.OrgID.String(), ProjectID: &projectID, Search: in.Search, Limit: in.Limit, Offset: in.Offset,
	})
	if err != nil {
		return nil, 0, err
	}
	readable := make([]*models.Identity, 0, len(identities))
	for _, identity := range identities {
		if permission.Can(string(IdentityActionRead), projectIdentitySubject, map[string]any{"identityId": identity.ID()}) {
			readable = append(readable, identity)
		}
	}
	details, err := s.withMetadata(ctx, readable)
	return details, total, err
}

func (s *Identities) withMetadata(ctx context.Context, identities []*models.Identity) ([]IdentityDetails, error) {
	ids := make([]string, len(identities))
	for i, identity := range identities {
		ids[i] = identity.ID()
	}
	metadata, err := s.deps.Metadata.ListMetadata(ctx, ids)
	if err != nil {
		return nil, err
	}
	out := make([]IdentityDetails, len(identities))
	for i, identity := range identities {
		out[i] = IdentityDetails{Identity: identity, Metadata: metadata[identity.ID()]}
	}
	return out, nil
}

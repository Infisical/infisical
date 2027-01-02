package service

import (
	"context"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrgIdentityAccess answers what the actor may do to identities of its own org.
type OrgIdentityAccess interface {
	// AssertOrgAccess refuses unless the actor's org permission allows the action on identities.
	AssertOrgAccess(ctx context.Context, actor *auth.Identity, action IdentityAction) error
	// AssertOutranks refuses with the message unless the actor holds every permission the identity's org roles grant.
	AssertOutranks(ctx context.Context, actor *auth.Identity, identityID string, action IdentityAction, message string) error
}

// RootOrg is the root organization an identity belongs to.
type RootOrg struct {
	ID, Name, Slug string
}

type RootOrgs interface {
	// FindIdentityRootOrg returns the root org where the identity holds an org role of its own, nil when none.
	FindIdentityRootOrg(ctx context.Context, identityID string) (*RootOrg, error)
}

type IdentitiesDeps struct {
	Identities       store.IdentityStore
	Memberships      Memberships
	Access           OrgIdentityAccess
	Admins           InstanceAdmins
	RootOrgs         RootOrgs
	Roles            IdentityRoleGrants
	Seats            IdentitySeats
	MembershipWriter IdentityMembershipWriter
	Metadata         IdentityMetadataReader
	Alerts           IdentityAlerts
	AccessTokens     *AccessTokens
	Tx               Tx
	Now              func() time.Time
}

// Identities creates, edits, disables and deletes machine identities.
// Spec: backend/src/domains/platform/machine-identities/ce/services/identities/service.ts.
type Identities struct{ deps IdentitiesDeps }

func NewIdentities(deps IdentitiesDeps) *Identities {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Identities{deps: deps}
}

func identityIDNotFound(identityID string) error {
	return errutil.NotFound("Failed to find identity with id %s", identityID)
}

// requireOrgMembership checks the identity is in the actor's org before the actor's permission, so an
// identity of another org is a 404 for everyone.
func (s *Identities) requireOrgMembership(ctx context.Context, actor *auth.Identity, identityID string, action IdentityAction) error {
	membership, err := s.deps.Memberships.FindEffectiveOrgMembership(ctx, identityID, actor.OrgID.String())
	if err != nil {
		return err
	}
	if membership == nil {
		return identityIDNotFound(identityID)
	}
	return s.deps.Access.AssertOrgAccess(ctx, actor, action)
}

// SetDisabled disables or enables an identity of the actor's org. Disabling refuses every token the
// identity holds in the same transaction, so the token check never has to read the identity.
func (s *Identities) SetDisabled(ctx context.Context, actor *auth.Identity, identityID string, disabled bool) (*models.Identity, error) {
	if err := s.requireOrgMembership(ctx, actor, identityID, IdentityActionEdit); err != nil {
		return nil, err
	}
	if err := assertMayModifyInstanceAdmin(ctx, s.deps.Admins, actor, identityID); err != nil {
		return nil, err
	}
	// A disabled identity could not enable itself again.
	if disabled && actor.Actor == auth.ActorTypeIdentity && strings.EqualFold(actor.ActorID.String(), identityID) {
		return nil, errutil.BadRequest("A machine identity can't disable itself. Ask an admin or another identity to disable it.")
	}
	identity, err := s.deps.Identities.FindByIDOnPrimary(ctx, identityID)
	if err != nil {
		return nil, err
	}
	if identity == nil {
		return nil, identityIDNotFound(identityID)
	}
	if err := identity.AssertNotProjectManaged(); err != nil {
		return nil, err
	}
	if !identity.IsOwnedBy(actor.OrgID.String()) {
		return nil, errutil.BadRequest("Machine identity '%s' belongs to another organization. Only the organization that owns it can disable or enable it.", identity.Name())
	}
	if err := s.deps.Access.AssertOutranks(ctx, actor, identityID, IdentityActionEdit, "Failed to disable or enable a more privileged identity"); err != nil {
		return nil, err
	}
	if identity.IsDisabled() == disabled {
		return identity, nil
	}
	if disabled {
		identity.Disable(s.deps.Now())
	} else {
		identity.Enable(s.deps.Now())
	}
	var saved *models.Identity
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Identities.Update(ctx, identity); err != nil {
			return err
		}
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

// RootOrg returns the root organization of the calling identity, nil when it holds no org role of its own.
func (s *Identities) RootOrg(ctx context.Context, identityID string) (*RootOrg, error) {
	return s.deps.RootOrgs.FindIdentityRootOrg(ctx, identityID)
}

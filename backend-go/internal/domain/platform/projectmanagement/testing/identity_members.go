package projectmanagementtest

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type IdentityMembersFixture struct {
	*RoleFixture
	Target          service.IdentityFact
	Member          *ac.Membership
	Active, OrgRead bool
	Changes         int
}

func NewIdentityMembersFixture(t *testing.T) *IdentityMembersFixture {
	t.Helper()
	f := &IdentityMembersFixture{RoleFixture: NewRoleFixture(t), Active: true, OrgRead: true}
	f.Target = service.IdentityFact{ID: uuid.New(), OrgID: f.Actor.OrgID, Name: "Deployer"}
	f.Management = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Projects: f.Service, ProjectPermissions: f,
		IdentityMembers: &service.IdentityMemberDeps{
			Directory: f, Members: f, Policy: f, Roles: f.Roles, Plan: f,
			Write: func(ctx context.Context, work func(context.Context, service.IdentityMemberTx) error) error {
				return work(ctx, f)
			},
			Changed: func(context.Context, ac.Scope) { f.Changes++ },
		},
	})
	return f
}

func (f *IdentityMembersFixture) Facts(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]service.IdentityFact, error) {
	out := map[uuid.UUID]service.IdentityFact{}
	for _, id := range ids {
		if id == f.Target.ID {
			out[id] = f.Target
		}
	}
	return out, nil
}

func (f *IdentityMembersFixture) Details(_ context.Context, _ []uuid.UUID, lockouts, metadata bool) (map[uuid.UUID]service.IdentityDetails, error) {
	d := service.IdentityDetails{Methods: []string{"universal-auth"}}
	if lockouts {
		d.LockedMethods = []string{"universal-auth"}
	}
	if metadata {
		d.Metadata = []service.IdentityMetadata{{ID: uuid.NewString(), Key: "team", Value: "platform"}}
	}
	return map[uuid.UUID]service.IdentityDetails{f.Target.ID: d}, nil
}

func (f *IdentityMembersFixture) Available(context.Context, ac.Scope) ([]service.IdentityFact, error) {
	if f.Member != nil || !f.Active {
		return nil, nil
	}
	return []service.IdentityFact{f.Target}, nil
}

func (f *IdentityMembersFixture) List(_ context.Context, scope ac.Scope) ([]*ac.Membership, error) {
	if f.Member == nil || !f.Member.IsInScope(scope) {
		return nil, nil
	}
	return []*ac.Membership{f.Member}, nil
}

func (f *IdentityMembersFixture) Find(_ context.Context, scope ac.Scope, id uuid.UUID) (*ac.Membership, error) {
	if f.Member == nil || !f.Member.IsInScope(scope) || f.Member.Actor().ID != id {
		return nil, nil
	}
	return f.Member, nil
}

func (f *IdentityMembersFixture) ByID(_ context.Context, id uuid.UUID) (*ac.Membership, error) {
	if f.Member == nil || f.Member.ID() != id {
		return nil, nil
	}
	return f.Member, nil
}

func (f *IdentityMembersFixture) Add(_ context.Context, row *ac.Membership, _ uuid.UUID) error {
	if f.Member != nil {
		return errutil.BadRequest("Identity is already a member")
	}
	f.Member = row
	return nil
}

func (f *IdentityMembersFixture) Change(_ context.Context, row *ac.Membership, roles []ac.RoleInput, ids ac.CustomRoleIDs, _ string) (*ac.Membership, error) {
	changed := ac.RestoreMembership(row.Record())
	if err := changed.ChangeRoles(roles, ids, time.Now()); err != nil {
		return nil, err
	}
	f.Member = changed
	return changed, nil
}

func (f *IdentityMembersFixture) Remove(context.Context, *ac.Membership, string) (*ac.Membership, error) {
	out := f.Member
	f.Member = nil
	return out, nil
}

func (f *IdentityMembersFixture) AssertOrgIdentityRead(context.Context, *auth.Identity) error {
	if !f.OrgRead {
		return errutil.Forbidden("Cannot read organization identities")
	}
	return nil
}

func (f *IdentityMembersFixture) ActiveOrgAccess(context.Context, uuid.UUID, uuid.UUID) (bool, error) {
	return f.Active, nil
}

func (*IdentityMembersFixture) NewPrivilegeSystem(context.Context, uuid.UUID) (bool, error) {
	return false, nil
}

// Package service grants an Agent Vault project's services and skills to its members directly, revokes those grants
// and lists who holds them. Spec: backend/src/ee/services/agent-vault-grant/agent-vault-grant-service.ts.
package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	"github.com/infisical/api/internal/domain/agentvault/grant/store"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
	memberstore "github.com/infisical/api/internal/domain/agentvault/member/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Permissions interface {
	GetPermission(ctx context.Context, actor *auth.Identity, projectID string) (*avservice.Permission, error)
}

// Candidates lists the project's members who could still be granted a resource.
type Candidates interface {
	ListMembers(ctx context.Context, f memberstore.ListFilter) ([]member.Member, int, error)
}

// Names reads the names audit events carry.
type Names interface {
	ActorNames(ctx context.Context, actors []member.Ref) (map[string]member.Name, error)
}

// PersonalValues drops the values of members who lost every way to reach a service.
type PersonalValues interface {
	ClearPersonalValues(ctx context.Context, projectID string, actors []member.Ref, serviceIDs []string) error
}

type Stores struct {
	Grants store.Store
	Values PersonalValues
}

type Deps struct {
	Grants     store.Store
	Tx         pgtx.Runner[Stores]
	Access     Permissions
	Candidates Candidates
	Names      Names
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// GranteeTypes is the order an unfiltered candidate list checks kinds in.
var GranteeTypes = []member.Type{member.TypeUser, member.TypeGroup, member.TypeMachineIdentity}

// Resource names the service or skill a request is about, by the id it sent.
type Resource struct {
	ProjectID string
	Kind      models.Kind
	ID        string
}

type ListInput struct {
	Resource
	Type   *member.Type
	Search string
	Limit  int
	Offset int
}

// Listed is a grantee or candidate with the other ways it reaches the resource.
type Listed[T any] struct {
	Item        T
	OtherAccess models.OtherAccess
}

// Change is the outcome of a grant or revoke, in the order the actors were named.
type Change struct {
	Target  models.Target
	Members []Changed
	Skipped []member.Ref
}

type Changed struct {
	member.Ref
	GrantedAt time.Time
	Name      *member.Name
}

// target refuses someone who can't manage grants before the resource is looked up, so an id stays unconfirmed.
func (s *Service) target(ctx context.Context, actor *auth.Identity, r Resource) (*models.Target, error) {
	permission, err := s.deps.Access.GetPermission(ctx, actor, r.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(avmodels.ActionManageMembers, avmodels.SubAccessBundles); err != nil {
		return nil, err
	}
	t, err := s.deps.Grants.FindTarget(ctx, r.Kind, r.ProjectID, r.ID)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, errutil.NotFound("%s", r.Kind.NotFoundMessage(r.ID))
	}
	return t, nil
}

func (s *Service) otherAccess(ctx context.Context, r Resource, t *models.Target, actors []member.Ref) (*models.AccessFacts, error) {
	if len(actors) == 0 {
		return &models.AccessFacts{}, nil
	}
	return s.deps.Grants.AccessFacts(ctx, r.Kind, r.ProjectID, t.ID, actors)
}

func (s *Service) ListMembers(ctx context.Context, actor *auth.Identity, in ListInput) ([]Listed[models.Grantee], int, error) {
	t, err := s.target(ctx, actor, in.Resource)
	if err != nil {
		return nil, 0, err
	}
	grantees, total, err := s.deps.Grants.ListGrantees(ctx, store.ListFilter{ProjectID: in.ProjectID, OrgID: actor.OrgID.String(),
		Kind: in.Kind, ResourceID: t.ID, Type: in.Type, Search: in.Search, Limit: in.Limit, Offset: in.Offset})
	if err != nil {
		return nil, 0, err
	}
	refs := make([]member.Ref, len(grantees))
	for i, g := range grantees {
		refs[i] = member.Ref{Type: g.Type, ID: g.ID}
	}
	facts, err := s.otherAccess(ctx, in.Resource, t, refs)
	if err != nil {
		return nil, 0, err
	}
	out := make([]Listed[models.Grantee], len(grantees))
	for i, g := range grantees {
		out[i] = Listed[models.Grantee]{Item: g, OtherAccess: facts.For(refs[i])}
	}
	return out, total, nil
}

func (s *Service) ListAvailable(ctx context.Context, actor *auth.Identity, in ListInput) ([]Listed[member.Member], int, error) {
	t, err := s.target(ctx, actor, in.Resource)
	if err != nil {
		return nil, 0, err
	}
	types := GranteeTypes
	if in.Type != nil {
		types = []member.Type{*in.Type}
	}
	members, total, err := s.deps.Candidates.ListMembers(ctx, memberstore.ListFilter{ProjectID: in.ProjectID,
		OrgID: actor.OrgID.String(), Types: types, Search: in.Search, Limit: in.Limit, Offset: in.Offset,
		ExcludeGrantOn: &memberstore.GrantOn{ResourceType: in.Kind.ResourceType(), ResourceID: t.ID}})
	if err != nil {
		return nil, 0, err
	}
	refs := make([]member.Ref, len(members))
	for i, m := range members {
		refs[i] = member.Ref{Type: m.Type, ID: m.ID}
	}
	facts, err := s.otherAccess(ctx, in.Resource, t, refs)
	if err != nil {
		return nil, 0, err
	}
	out := make([]Listed[member.Member], len(members))
	for i, m := range members {
		out[i] = Listed[member.Member]{Item: m, OtherAccess: facts.For(refs[i])}
	}
	return out, total, nil
}

// assertInProject names the first actor outside the project, and whether it is there through a group.
func (s *Service) assertInProject(ctx context.Context, r Resource, actors []member.Ref) error {
	found, err := s.deps.Grants.ProjectMembers(ctx, r.ProjectID, actors)
	if err != nil {
		return err
	}
	missing := []member.Ref{}
	for _, a := range actors {
		if !found[a.Key()] {
			missing = append(missing, a)
		}
	}
	for _, a := range missing {
		again, err := s.deps.Grants.ProjectMembers(ctx, r.ProjectID, []member.Ref{a})
		if err != nil {
			return err
		}
		if again[a.Key()] {
			continue
		}
		if a.Type != member.TypeGroup {
			viaGroup, err := s.deps.Grants.InProjectThroughGroup(ctx, r.ProjectID, a)
			if err != nil {
				return err
			}
			if viaGroup {
				return errutil.BadRequest("%s", models.ThroughGroupMessage(a, r.Kind))
			}
		}
		return errutil.BadRequest("%s", models.NotMemberMessage(a))
	}
	if len(missing) > 0 {
		return errutil.BadRequest("%s", models.UnconfirmedMessage)
	}
	return nil
}

func named(actors []member.Ref, names map[string]member.Name, at map[string]time.Time) []Changed {
	out := make([]Changed, len(actors))
	for i, a := range actors {
		out[i] = Changed{Ref: a, GrantedAt: at[a.Key()]}
		if n, ok := names[a.Key()]; ok {
			out[i].Name = &n
		}
	}
	return out
}

// Add grants the resource to project members. One who already holds it is skipped.
func (s *Service) Add(ctx context.Context, actor *auth.Identity, r Resource, users, groups, identities []string) (*Change, error) {
	t, err := s.target(ctx, actor, r)
	if err != nil {
		return nil, err
	}
	actors := models.Requested(users, groups, identities)
	if err := s.assertInProject(ctx, r, actors); err != nil {
		return nil, err
	}
	names, err := s.deps.Names.ActorNames(ctx, actors)
	if err != nil {
		return nil, err
	}
	out := &Change{Target: *t, Members: []Changed{}, Skipped: []member.Ref{}}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if ok, err := st.Grants.LockTarget(ctx, r.Kind, r.ProjectID, t.ID); err != nil || !ok {
			return orNotFound(err, r)
		}
		existing, err := st.Grants.FindGrants(ctx, r.Kind, r.ProjectID, t.ID, nil)
		if err != nil {
			return err
		}
		held := map[string]bool{}
		for _, g := range existing {
			held[g.Actor.Key()] = true
		}
		grant := []member.Ref{}
		for _, a := range actors {
			if held[a.Key()] {
				out.Skipped = append(out.Skipped, a)
			} else {
				grant = append(grant, a)
			}
		}
		if len(grant) == 0 {
			return nil
		}
		still, err := st.Grants.LockProjectMemberships(ctx, r.ProjectID, grant)
		if err != nil {
			return err
		}
		for _, a := range grant {
			if !still[a.Key()] {
				return errutil.BadRequest("%s", models.GoneMessage(a))
			}
		}
		created, err := st.Grants.CreateGrants(ctx, actor.OrgID.String(), r.ProjectID, r.Kind, t.ID, grant)
		if errors.Is(err, store.ErrAlreadyGranted) {
			return errutil.BadRequest("%s", r.Kind.AlreadyHasMessage())
		}
		if err != nil {
			return err
		}
		at := map[string]time.Time{}
		for _, g := range created {
			at[g.Actor.Key()] = g.CreatedAt
		}
		out.Members = named(grant, names, at)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// Remove revokes members' direct grants. Revoking a service also drops the personal values of those who no longer
// reach it another way.
func (s *Service) Remove(ctx context.Context, actor *auth.Identity, r Resource, users, groups, identities []string) (*Change, error) {
	t, err := s.target(ctx, actor, r)
	if err != nil {
		return nil, err
	}
	actors := models.Requested(users, groups, identities)
	names, err := s.deps.Names.ActorNames(ctx, actors)
	if err != nil {
		return nil, err
	}
	out := &Change{Target: *t, Members: []Changed{}, Skipped: []member.Ref{}}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if ok, err := st.Grants.LockTarget(ctx, r.Kind, r.ProjectID, t.ID); err != nil || !ok {
			return orNotFound(err, r)
		}
		grants, err := st.Grants.FindGrants(ctx, r.Kind, r.ProjectID, t.ID, actors)
		if err != nil {
			return err
		}
		byKey := map[string]models.Grant{}
		for _, g := range grants {
			byKey[g.Actor.Key()] = g
		}
		removed, ids := []member.Ref{}, []string{}
		for _, a := range actors {
			if g, ok := byKey[a.Key()]; ok {
				removed, ids = append(removed, a), append(ids, g.MembershipID)
			} else {
				out.Skipped = append(out.Skipped, a)
			}
		}
		if len(removed) == 0 {
			return nil
		}
		if err := st.Grants.DeleteGrants(ctx, ids); err != nil {
			return err
		}
		if r.Kind == models.KindService {
			if err := st.Values.ClearPersonalValues(ctx, r.ProjectID, removed, []string{t.ID}); err != nil {
				return err
			}
		}
		out.Members = named(removed, names, nil)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func orNotFound(err error, r Resource) error {
	if err != nil {
		return err
	}
	return errutil.NotFound("%s", r.Kind.NotFoundMessage(r.ID))
}

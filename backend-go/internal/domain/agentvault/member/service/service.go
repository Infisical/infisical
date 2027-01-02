// Package service lists, adds, changes the role of and removes an Agent Vault project's members. Spec: backend/src/ee/services/agent-vault-member/agent-vault-membership-service.ts.
package service

import (
	"context"
	"log/slog"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Permissions interface {
	GetPermission(ctx context.Context, actor *auth.Identity, projectID string) (*avservice.Permission, error)
}

type Deps struct {
	Members    store.Store
	Tx         pgtx.Runner[Stores]
	Access     Permissions
	Privileges PrivilegeSystem
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// Each kind of member is its own subject, so a role can read users without identities.
var subjectOf = map[models.Type]string{
	models.TypeUser: avmodels.SubMember, models.TypeGroup: avmodels.SubGroups, models.TypeMachineIdentity: avmodels.SubIdentity,
}

type ListInput struct {
	ProjectID string
	Type      *models.Type
	Search    string
	Limit     int
	Offset    int
}

func asked(in ListInput) []models.Type {
	if in.Type != nil {
		return []models.Type{*in.Type}
	}
	return models.AllTypes
}

func (s *Service) filter(actor *auth.Identity, in ListInput, types []models.Type) store.ListFilter {
	return store.ListFilter{ProjectID: in.ProjectID, OrgID: actor.OrgID.String(), Types: types, Search: in.Search, Limit: in.Limit, Offset: in.Offset}
}

// List shows only the kinds the caller can read, and refuses when it can read none of those asked.
func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]models.Member, int, error) {
	permission, err := s.deps.Access.GetPermission(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, 0, err
	}
	kinds := asked(in)
	readable := []models.Type{}
	for _, t := range kinds {
		if permission.Can(avmodels.ActionRead, subjectOf[t]) {
			readable = append(readable, t)
		}
	}
	if len(readable) == 0 {
		return nil, 0, permission.Assert(avmodels.ActionRead, subjectOf[kinds[0]])
	}
	return s.deps.Members.ListMembers(ctx, s.filter(actor, in, readable))
}

// ListAvailable offers only kinds the caller could add, so each has to be both readable and addable.
func (s *Service) ListAvailable(ctx context.Context, actor *auth.Identity, in ListInput) ([]models.Actor, int, error) {
	permission, err := s.deps.Access.GetPermission(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, 0, err
	}
	kinds := asked(in)
	offered := []models.Type{}
	for _, t := range kinds {
		if permission.Can(avmodels.ActionRead, subjectOf[t]) && permission.Can(avmodels.ActionCreate, subjectOf[t]) {
			offered = append(offered, t)
		}
	}
	if len(offered) == 0 {
		if err := permission.Assert(avmodels.ActionRead, subjectOf[kinds[0]]); err != nil {
			return nil, 0, err
		}
		return nil, 0, permission.Assert(avmodels.ActionCreate, subjectOf[kinds[0]])
	}
	return s.deps.Members.ListAvailable(ctx, s.filter(actor, in, offered))
}

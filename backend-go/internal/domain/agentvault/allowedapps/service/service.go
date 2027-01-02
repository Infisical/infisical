// Package service reads and saves which apps members may connect to a project. Blocking an app revokes its
// connections in the same transaction. Spec: backend/src/ee/services/agent-vault-allowed-apps/agent-vault-allowed-apps-service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/allowedapps/models"
	"github.com/infisical/api/internal/domain/agentvault/allowedapps/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct{ Apps store.Store }

type Permissions interface {
	GetPermission(ctx context.Context, actor *auth.Identity, projectID string) (*avservice.Permission, error)
}

// Revocations tells the managed MCP gateway about revoked app sessions. It never fails: a session it misses is still
// refused at its next refresh.
type Revocations interface {
	MarkRevoked(ctx context.Context, sessionIDs []string)
}

type Deps struct {
	Tx          pgtx.Runner[Stores]
	Apps        store.Store
	Access      Permissions
	Revocations Revocations
	Now         func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

const subOrgMessage = "Apps connect only to projects in the parent organization, so allowed apps can't be set in a sub-organization's project."

func (s *Service) Get(ctx context.Context, actor *auth.Identity, projectID string) (models.Resolved, error) {
	permission, err := s.deps.Access.GetPermission(ctx, actor, projectID)
	if err != nil {
		return models.Resolved{}, err
	}
	if err := permission.Assert(avmodels.ActionRead, avmodels.SubSettings); err != nil {
		return models.Resolved{}, err
	}
	config, err := s.deps.Apps.FindByProjectID(ctx, projectID)
	if err != nil {
		return models.Resolved{}, err
	}
	return config.Resolve(), nil
}

// UpdateResult is the saved choice, the switches the save flipped and how many app sessions it disconnected.
type UpdateResult struct {
	Allowed      models.Resolved
	Changes      models.Patch
	Disconnected int
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, projectID string, patch models.Patch) (*UpdateResult, error) {
	permission, err := s.deps.Access.GetPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(avmodels.ActionEdit, avmodels.SubSettings); err != nil {
		return nil, err
	}
	if err := permission.Assert(avmodels.ActionRevokeAny, avmodels.SubSessions); err != nil {
		return nil, err
	}
	// Apps sign in only in the parent organization, like MCP gateways.
	if actor.RootOrgID != uuid.Nil && actor.RootOrgID != actor.OrgID {
		return nil, errutil.BadRequest(subOrgMessage)
	}

	var result UpdateResult
	var revoked []string
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Apps.LockProject(ctx, projectID); err != nil {
			return err
		}
		if err := st.Apps.LockMcpGatewaysForShare(ctx, projectID); err != nil {
			return err
		}
		current, err := st.Apps.FindByProjectID(ctx, projectID)
		if err != nil {
			return err
		}
		next := models.NewConfig(patch)
		if current != nil {
			next = current.Apply(patch)
		}
		if err := st.Apps.Upsert(ctx, projectID, next); err != nil {
			return err
		}
		// Every blocked app, not only the ones this save turned off, so a sign-in a pod on the previous release let
		// through is revoked too.
		connected, err := st.Apps.FindActiveAppClientIDs(ctx, projectID)
		if err != nil {
			return err
		}
		blocked := []string{}
		for _, clientID := range connected {
			if !next.Allows(clientID) {
				blocked = append(blocked, clientID)
			}
		}
		if revoked, err = st.Apps.RevokeActiveByClientIDs(ctx, projectID, blocked, s.deps.Now()); err != nil {
			return err
		}
		result = UpdateResult{Allowed: next.Resolve(), Changes: models.Changes(current, patch), Disconnected: len(revoked)}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.deps.Revocations.MarkRevoked(ctx, revoked)
	return &result, nil
}

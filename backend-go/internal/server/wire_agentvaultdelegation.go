package server

import (
	"context"
	"errors"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	delegationhandler "github.com/infisical/api/internal/domain/agentvault/delegation/handler"
	delegationservice "github.com/infisical/api/internal/domain/agentvault/delegation/service"
	delegationstore "github.com/infisical/api/internal/domain/agentvault/delegation/store"
	memberstore "github.com/infisical/api/internal/domain/agentvault/member/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *delegationhandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/delegation",
		Build: func(ctx context.Context, w *Wiring) error {
			access := agentVaultAccess{w}
			svc := delegationservice.New(ctx, w.Logger, &delegationservice.Deps{
				Delegations: delegationstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) delegationservice.Stores {
					return delegationservice.Stores{Delegations: delegationstore.NewPostgres(c)}
				}),
				Access:     access,
				Reaches:    agentVaultReaches{access},
				Candidates: memberstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
			})
			handler = delegationhandler.New(svc, access, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/delegations", handler.Register)
		},
	})
}

// agentVaultReaches reads another actor's reach as a session minted for it would. agentVaultActorContext builds that
// actor's context in the requester's org; a non-member reaches nothing.
type agentVaultReaches struct{ access agentVaultAccess }

func (r agentVaultReaches) ReachOf(ctx context.Context, requester *auth.Identity, projectID string, actorType auth.ActorType, actorID string) (avmodels.Reach, error) {
	id, err := uuid.Parse(actorID)
	if err != nil {
		return avmodels.HeldGrants(nil, nil), nil
	}
	reach, err := r.access.svc().GetReachability(ctx, &auth.Identity{OrgID: requester.OrgID, Actor: actorType, ActorID: id}, projectID)
	if err != nil {
		var appErr *errutil.Error
		if errors.As(err, &appErr) && appErr.Name == "ProjectMembershipNotFound" {
			return avmodels.HeldGrants(nil, nil), nil
		}
		return avmodels.Reach{}, err
	}
	return reach.Reach, nil
}

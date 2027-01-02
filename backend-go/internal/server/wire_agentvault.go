package server

import (
	"context"

	"github.com/google/uuid"

	agentvaultservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	agentvaultstore "github.com/infisical/api/internal/domain/agentvault/agentvault/store"
	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesscontrolstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AgentVaultServiceName is the Agent Vault permission, reach and project resolution every Agent Vault capability
// checks through.
const AgentVaultServiceName = "agentvault/agentvault"

func init() {
	RegisterDomain(Domain{
		Name: AgentVaultServiceName,
		Build: func(_ context.Context, w *Wiring) error {
			grants := accesscontrolservice.NewActorGrants(w.Logger, accesscontrolservice.ActorGrantsDeps{
				Grants:                   accesscontrolstore.NewGrantsPostgres(pgtx.PoolConn(w.Infra.DB)),
				Cache:                    w.Infra.KeyStore,
				FingerprintCheckInterval: accesscontrolservice.DefaultFingerprintCheckInterval,
			})
			Provide(w, AgentVaultServiceName, agentvaultservice.New(w.Logger, &agentvaultservice.Deps{
				Store:       agentvaultstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Membership:  agentVaultMembership{permission: w.Services.Platform.Permission},
				ActorGrants: agentVaultGrants{grants: grants},
			}))
			return nil
		},
	})
}

type agentVaultMembership struct{ permission *permission.Service }

func (m agentVaultMembership) AssertAgentVaultMember(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, err := m.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID, ActorAuthMethod: actor.AuthMethod,
		ActorOrgID: actor.OrgID, ActionProjectType: permission.ActionProjectType("agent-vault"),
	})
	return err
}

type agentVaultGrants struct {
	grants *accesscontrolservice.ActorGrants
}

func (g agentVaultGrants) ProjectGrants(ctx context.Context, actor accesscontrol.Actor, orgID uuid.UUID, projectID string) (accesscontrol.ActorGrants, error) {
	return g.grants.GetCachedProjectGrants(ctx, actor, orgID, projectID)
}

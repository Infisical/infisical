package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	proxyhandler "github.com/infisical/api/internal/domain/agentvault/proxy/handler"
	proxyservice "github.com/infisical/api/internal/domain/agentvault/proxy/service"
	proxystore "github.com/infisical/api/internal/domain/agentvault/proxy/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauthservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *proxyhandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/proxy",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			resourceAuth := agentVaultResourceAuth{w}
			svc := proxyservice.New(ctx, w.Logger, &proxyservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) proxyservice.Stores {
					return proxyservice.Stores{Proxies: proxystore.NewPostgres(c)}
				}),
				Proxies:     proxystore.NewPostgres(conn),
				Projects:    agentVaultProjects{db: w.Infra.DB},
				Permission:  agentVaultProxyPermission{w.Services.Platform.Permission},
				AuthMethods: resourceAuth,
				AuthMethodsTx: func(tx *pgtx.Tx) proxyservice.AuthMethodsTx {
					return agentVaultResourceAuthTx{resourceAuth.service().Within(tx)}
				},
				Tokens: resourceAuth,
				Keys:   agentVaultKeys{w},
			})
			handler = proxyhandler.New(w.Logger, svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/proxies", handler.Register)
		},
	})
}

const agentVaultProjectType = "agent-vault"

// agentVaultProjects reads projects and agent_vault_proxies directly, on the primary: a project created a moment
// ago (signup creates one and opens it straight away) may not be on a replica yet.
// TODO(port): agent-vault-core — move behind the Agent Vault project resolver once it is ported.
type agentVaultProjects struct{ db pg.DB }

func (p agentVaultProjects) Resolve(ctx context.Context, orgID string, projectID *string) (string, error) {
	if projectID != nil {
		var id string
		err := p.db.Primary().QueryRow(ctx, `SELECT id FROM projects
			WHERE "orgId" = @orgId AND type = @type AND "deleteAfter" IS NULL AND id = @id`,
			pgx.NamedArgs{"orgId": orgID, "type": agentVaultProjectType, "id": *projectID}).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", errutil.NotFound("Agent Vault project with ID '%s' not found in this organization", *projectID)
		}
		if err != nil {
			return "", errutil.DatabaseErr("Failed to find the Agent Vault project").WithErrf("agentVaultProjects.Resolve: %w", err)
		}
		return id, nil
	}
	// Clients that predate projects send no projectId and go to the org's original project.
	var id string
	err := p.db.Primary().QueryRow(ctx, `SELECT id FROM projects
		WHERE "orgId" = @orgId AND type = @type AND "deleteAfter" IS NULL AND "isAgentVaultOriginal" = true LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "type": agentVaultProjectType}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.BadRequest("This request has no projectId. Pass the ID of the Agent Vault project to use as projectId, or update your Infisical CLI so it sends one.")
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find the Agent Vault project").WithErrf("agentVaultProjects.Resolve: %w", err)
	}
	return id, nil
}

func (p agentVaultProjects) ProjectOfProxy(ctx context.Context, orgID string, proxyID uuid.UUID) (string, error) {
	var id string
	err := p.db.Primary().QueryRow(ctx, `SELECT pr.id FROM agent_vault_proxies p JOIN projects pr ON pr.id = p."projectId"
		WHERE p.id = @proxyId AND p.type = 'proxy' AND pr."orgId" = @orgId AND pr.type = @type AND pr."deleteAfter" IS NULL`,
		pgx.NamedArgs{"proxyId": proxyID, "orgId": orgID, "type": agentVaultProjectType}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find the proxy").WithErrf("agentVaultProjects.ProjectOfProxy: %w", err)
	}
	return id, nil
}

// agentVaultProxyPermission applies the Agent Vault roles: the built-in admin gets every proxy action, anyone
// else (a custom role included) only reads. GetProjectPermission still decides membership, org and project type.
// TODO(port): agent-vault-core — use the Agent Vault permission service (AgentVaultProjectRoles, additional
// privileges) once it is ported.
type agentVaultProxyPermission struct{ permission *permission.Service }

func (p agentVaultProxyPermission) ProxyActions(ctx context.Context, actor *auth.Identity, projectID string) (proxyservice.Actions, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectType(agentVaultProjectType),
	})
	if err != nil {
		return nil, err
	}
	if isBuiltInAgentVaultAdmin(result) {
		return proxyservice.Actions{
			proxyservice.ActionRead: true, proxyservice.ActionCreate: true, proxyservice.ActionEdit: true,
			proxyservice.ActionDelete: true, proxyservice.ActionIssueToken: true, proxyservice.ActionRevoke: true,
		}, nil
	}
	return proxyservice.Actions{proxyservice.ActionRead: true}, nil
}

func isBuiltInAgentVaultAdmin(result *permission.GetProjectPermissionResult) bool {
	for _, membership := range result.Memberships {
		for _, role := range membership.Roles {
			if role.Role == project.RoleAdmin {
				return true
			}
		}
	}
	return false
}

type agentVaultResourceAuth struct{ w *Wiring }

func (a agentVaultResourceAuth) service() *resourceauthservice.Service {
	return Resolve[*resourceauthservice.Service](a.w, "platform/resourceauth")
}

func proxyResource(proxyID uuid.UUID) resourceauthmodels.ResourceRef {
	return resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceAgentVaultProxy, ID: proxyID.String()}
}

func (a agentVaultResourceAuth) HasMethod(ctx context.Context, proxyID uuid.UUID) (bool, error) {
	method, err := a.service().FindMethod(ctx, proxyResource(proxyID))
	return method != "", err
}

func (a agentVaultResourceAuth) IssueProxyToken(proxyID uuid.UUID, orgID string, tokenVersion int) (string, error) {
	return a.service().IssueAccessToken(proxyResource(proxyID), orgID, tokenVersion)
}

type agentVaultResourceAuthTx struct {
	tx *resourceauthservice.Transaction
}

func (a agentVaultResourceAuthTx) BindToken(ctx context.Context, proxyID uuid.UUID) error {
	return a.tx.Bind(ctx, proxyResource(proxyID), &resourceauthservice.BindInput{
		SetMethodInput: resourceauthservice.SetMethodInput{Method: resourceauthmodels.MethodToken},
	})
}

func (a agentVaultResourceAuthTx) DropPendingTokens(ctx context.Context, proxyID uuid.UUID) error {
	return a.tx.DropPendingTokens(ctx, proxyResource(proxyID))
}

type agentVaultKeys struct{ w *Wiring }

func (k agentVaultKeys) SealRootCaKey(ctx context.Context, projectID string, privateKeyPEM []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](k.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Encrypt(privateKeyPEM)
}

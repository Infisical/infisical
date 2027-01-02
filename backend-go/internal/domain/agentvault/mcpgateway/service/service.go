// Package service holds the admin use cases of Agent Vault MCP gateways: list, create, settings, token rotation,
// revoke and delete. Spec: backend/src/ee/services/agent-vault-mcp-gateway/agent-vault-mcp-gateway-service.ts.
package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/models"
	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/store"
	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	proxystore "github.com/infisical/api/internal/domain/agentvault/proxy/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a ProjectPermissionAgentVaultProxyActions value: MCP gateways share the proxies' permission subject.
type Action string

const (
	ActionRead       Action = "read"
	ActionCreate     Action = "create"
	ActionEdit       Action = "edit"
	ActionDelete     Action = "delete"
	ActionIssueToken Action = "issue-token"
	ActionRevoke     Action = "revoke"
)

const permissionSubject = "agent-vault-proxies"

// Actions are the proxy actions the actor holds in a project.
type Actions map[Action]bool

// Permission resolves the actor's proxy actions in an Agent Vault project. It fails with the permission service's
// error (ProjectMembershipNotFound for a non-member).
type Permission interface {
	McpGatewayActions(ctx context.Context, actor *auth.Identity, projectID string) (Actions, error)
}

// Projects finds the Agent Vault project a request acts on.
type Projects interface {
	// Resolve returns the org's project with that id, or its original project when projectID is nil.
	Resolve(ctx context.Context, orgID string, projectID *string) (string, error)
	// ProjectOfMcpGateway returns the live Agent Vault project of the org holding the gateway, "" when none does.
	ProjectOfMcpGateway(ctx context.Context, orgID string, gatewayID uuid.UUID) (string, error)
}

// AuthMethods reads the gateway's resource auth binding and signs its token.
type AuthMethods interface {
	HasMethod(ctx context.Context, gatewayID uuid.UUID) (bool, error)
	IssueProxyToken(gatewayID uuid.UUID, orgID string, tokenVersion int) (string, error)
}

// AuthMethodsTx writes the gateway's resource auth binding in the gateway's transaction.
type AuthMethodsTx interface {
	BindToken(ctx context.Context, gatewayID uuid.UUID) error
	DropPendingTokens(ctx context.Context, gatewayID uuid.UUID) error
}

type Stores struct {
	Gateways store.Store
	Sessions store.AppSessions
}

type Deps struct {
	Tx            pgtx.Runner[Stores]
	Gateways      store.Store
	Projects      Projects
	Permission    Permission
	AuthMethods   AuthMethods
	AuthMethodsTx func(tx *pgtx.Tx) AuthMethodsTx
	Instance      models.Instance
	Now           func() time.Time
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

// Instance is what the handler needs to show a gateway's availability.
func (s *Service) Instance() models.Instance { return s.deps.Instance }

// OrgOf is the organization the actor acts in.
func OrgOf(actor *auth.Identity) models.Org {
	return models.Org{ID: actor.OrgID.String(), RootID: actor.RootOrgID.String()}
}

func notFound(id uuid.UUID) error {
	return errutil.NotFound("MCP gateway with ID '%s' not found", id)
}

func nameTaken(name string) error {
	return errutil.BadRequest("%s", models.NameTakenMessage(name))
}

func isMembershipNotFound(err error) bool {
	var apiErr *errutil.Error
	return errors.As(err, &apiErr) && apiErr.Name == "ProjectMembershipNotFound"
}

func (s *Service) authorize(ctx context.Context, actor *auth.Identity, projectID string, action Action) (Actions, error) {
	actions, err := s.deps.Permission.McpGatewayActions(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !actions[action] {
		return nil, errutil.PermissionDenied(string(action), permissionSubject, []any{})
	}
	return actions, nil
}

func (s *Service) assertCanServe(actor *auth.Identity) error {
	if reason := s.deps.Instance.CantServeReason(OrgOf(actor)); reason != "" {
		return errutil.BadRequest("%s", reason)
	}
	return nil
}

// scoped is a gateway addressed by id: another org, a deleted project, a project the actor is not a member of, a
// proxy's id and a missing row all read as the gateway's 404. With the instance's switch off the managed MCP gateway
// doesn't exist as far as anyone can tell.
func (s *Service) scoped(ctx context.Context, actor *auth.Identity, id uuid.UUID, action Action) (*models.Gateway, error) {
	projectID, err := s.deps.Projects.ProjectOfMcpGateway(ctx, actor.OrgID.String(), id)
	if err != nil {
		return nil, err
	}
	if projectID == "" {
		return nil, notFound(id)
	}
	if _, err := s.authorize(ctx, actor, projectID, action); err != nil {
		if isMembershipNotFound(err) {
			return nil, notFound(id)
		}
		return nil, err
	}
	// Primary: the project lookup above read the primary, and a gateway created a moment ago may not be on a replica.
	gateway, err := s.deps.Gateways.FindInProject(ctx, id, projectID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if gateway == nil || (gateway.IsManaged() && !s.deps.Instance.ManagedEnabled) {
		return nil, notFound(id)
	}
	return gateway, nil
}

type ListInput struct {
	ProjectID  *string
	Search     string
	OrderBy    proxystore.OrderBy
	Descending bool
	Limit      int
	Offset     int
}

type ListResult struct {
	Gateways []*models.Gateway
	Total    int
	// ShowsSettings: whoever can change a gateway's settings sees them; everyone else sees what connecting an app needs.
	ShowsSettings bool
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) (*ListResult, error) {
	projectID, err := s.deps.Projects.Resolve(ctx, actor.OrgID.String(), in.ProjectID)
	if err != nil {
		return nil, err
	}
	actions, err := s.authorize(ctx, actor, projectID, ActionRead)
	if err != nil {
		return nil, err
	}
	created := false
	if s.deps.Instance.ManagedEnabled {
		if created, err = s.deps.Gateways.EnsureManaged(ctx, projectID); err != nil {
			return nil, err
		}
	}
	from := pgtx.Replica
	if created {
		// A row just created isn't on the replica yet.
		from = pgtx.Primary
	}
	gateways, total, err := s.deps.Gateways.List(ctx, store.ListFilter{
		ProjectID: projectID, Search: in.Search, OrderBy: in.OrderBy, Descending: in.Descending,
		Limit: in.Limit, Offset: in.Offset, ExcludeManaged: !s.deps.Instance.ManagedEnabled, From: from,
	})
	if err != nil {
		return nil, err
	}
	return &ListResult{Gateways: gateways, Total: total, ShowsSettings: actions[ActionEdit]}, nil
}

type CreateInput struct {
	ProjectID    *string
	Name         string
	Description  *string
	PublicURL    string
	PollInterval int
}

// WithToken is a gateway and the only copy of its new token.
type WithToken struct {
	Gateway *models.Gateway
	Token   string
}

func (s *Service) assertPublicURLFree(ctx context.Context, st Stores, orgID, publicURL string, excludeID *uuid.UUID) error {
	// Names the project, which org members can already see, but not its gateway, which the caller may not see.
	project, err := st.Gateways.FindProjectUsingPublicURL(ctx, orgID, publicURL, excludeID)
	if err != nil {
		return err
	}
	if project != "" {
		return errutil.Conflict("'%s' is already used by an MCP gateway in project '%s'. Each MCP gateway needs its own public URL.", publicURL, project)
	}
	return nil
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*WithToken, error) {
	projectID, err := s.deps.Projects.Resolve(ctx, actor.OrgID.String(), in.ProjectID)
	if err != nil {
		return nil, err
	}
	if _, err := s.authorize(ctx, actor, projectID, ActionCreate); err != nil {
		return nil, err
	}
	publicURL, err := models.ParsePublicURL(in.PublicURL, s.deps.Instance)
	if err != nil {
		return nil, err
	}
	if err := s.assertCanServe(actor); err != nil {
		return nil, err
	}
	existing, err := s.deps.Gateways.FindByName(ctx, projectID, in.Name)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, nameTaken(in.Name)
	}
	orgID := actor.OrgID.String()
	var created *models.Gateway
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		// The project's lock is taken before the org's URL lock, the order every write that takes both uses.
		if err := st.Gateways.LockProjectForCreate(ctx, projectID); err != nil {
			return err
		}
		count, err := st.Gateways.CountByProject(ctx, projectID)
		if err != nil {
			return err
		}
		if count >= proxymodels.MaxPerProject {
			return errutil.BadRequest("%s", models.LimitReachedMessage())
		}
		if err := st.Gateways.LockOrgPublicURLs(ctx, orgID); err != nil {
			return err
		}
		if err := s.assertPublicURLFree(ctx, st, orgID, publicURL, nil); err != nil {
			return err
		}
		if created, err = st.Gateways.Create(ctx, models.NewGateway(projectID, in.Name, in.Description, publicURL, in.PollInterval)); err != nil {
			return err
		}
		return s.deps.AuthMethodsTx(tx).BindToken(ctx, created.ID())
	})
	if errors.Is(err, store.ErrNameTaken) {
		return nil, nameTaken(in.Name)
	}
	if err != nil {
		return nil, err
	}
	return s.withToken(created)
}

func (s *Service) withToken(gateway *models.Gateway) (*WithToken, error) {
	token, err := s.deps.AuthMethods.IssueProxyToken(gateway.ID(), gateway.OrgID(), gateway.TokenVersion())
	if err != nil {
		return nil, err
	}
	return &WithToken{Gateway: gateway, Token: token}, nil
}

// UpdateInput is an admin's change; PublicURL is as typed and is canonicalised here.
type UpdateInput struct {
	Name         *string
	Description  **string
	PublicURL    *string
	PollInterval *int
	Enabled      *bool
}

// Updated is the gateway as saved and, when its public URL moved, how many app sessions that disconnected.
type Updated struct {
	Gateway                     *models.Gateway
	DisconnectedAppSessionCount *int
}

// Update changes a gateway's settings. An app's sign-in is bound to the gateway and to the URL it signed in at, so a
// new public URL revokes the gateway's app sessions in the same transaction. Turning the managed gateway off pauses
// it and keeps its sessions: every call reads the row.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, id uuid.UUID, in UpdateInput) (*Updated, error) {
	gateway, err := s.scoped(ctx, actor, id, ActionEdit)
	if err != nil {
		return nil, err
	}
	update := models.Update{Name: in.Name, Description: in.Description, PollInterval: in.PollInterval, Enabled: in.Enabled, PublicURL: in.PublicURL}
	if err := gateway.CheckUpdate(update); err != nil {
		return nil, err
	}
	if in.Name != nil && *in.Name != gateway.Name() {
		existing, err := s.deps.Gateways.FindByName(ctx, gateway.ProjectID(), *in.Name)
		if err != nil {
			return nil, err
		}
		if existing != nil {
			return nil, nameTaken(*in.Name)
		}
	}
	if in.PublicURL != nil {
		canonical, err := models.ParsePublicURL(*in.PublicURL, s.deps.Instance)
		if err != nil {
			return nil, err
		}
		if err := s.assertCanServe(actor); err != nil {
			return nil, err
		}
		update.PublicURL = &canonical
	}

	var result *Updated
	if update.PublicURL == nil {
		gateway.Apply(update)
		saved, err := s.deps.Gateways.Save(ctx, gateway)
		result = &Updated{Gateway: saved}
		err = s.updateErr(err, saved, id, gateway.Name())
		if err != nil {
			return nil, err
		}
		return result, nil
	}
	orgID := actor.OrgID.String()
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Gateways.LockOrgPublicURLs(ctx, orgID); err != nil {
			return err
		}
		current, err := st.Gateways.FindInProject(ctx, id, gateway.ProjectID(), pgtx.Primary)
		if err != nil {
			return err
		}
		if current == nil {
			return notFound(id)
		}
		moves := current.ChangesPublicURL(*update.PublicURL)
		if moves {
			if err := s.assertPublicURLFree(ctx, st, orgID, *update.PublicURL, &id); err != nil {
				return err
			}
		}
		current.Apply(update)
		// The update locks the row first, so a sign-in recorded through the old URL either committed before it, and
		// is revoked below, or sees the new URL and is refused.
		saved, err := st.Gateways.Save(ctx, current)
		if err := s.updateErr(err, saved, id, current.Name()); err != nil {
			return err
		}
		result = &Updated{Gateway: saved}
		if !moves {
			return nil
		}
		count, err := st.Sessions.RevokeActiveByMcpGateway(ctx, id, s.deps.Now())
		result.DisconnectedAppSessionCount = &count
		return err
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) updateErr(err error, saved *models.Gateway, id uuid.UUID, name string) error {
	if errors.Is(err, store.ErrNameTaken) {
		return nameTaken(name)
	}
	if err != nil {
		return err
	}
	if saved == nil {
		return notFound(id)
	}
	return nil
}

// Deleted is the gateway as it was and how many app sessions deleting it disconnected.
type Deleted struct {
	Gateway                     *models.Gateway
	DisconnectedAppSessionCount int
}

// Delete locks the row before revoking, so no sign-in through the gateway is recorded between the revoke and the
// delete, whose SET NULL would leave that session unrevoked.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*Deleted, error) {
	gateway, err := s.scoped(ctx, actor, id, ActionDelete)
	if err != nil {
		return nil, err
	}
	if err := gateway.AssertSelfHosted(models.ActionDeleted); err != nil {
		return nil, err
	}
	deleted := &Deleted{Gateway: gateway}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		found, err := st.Gateways.LockForUpdate(ctx, id)
		if err != nil {
			return err
		}
		if !found {
			return notFound(id)
		}
		if deleted.DisconnectedAppSessionCount, err = st.Sessions.RevokeActiveByMcpGateway(ctx, id, s.deps.Now()); err != nil {
			return err
		}
		return st.Gateways.Delete(ctx, id)
	})
	if err != nil {
		return nil, err
	}
	return deleted, nil
}

func (s *Service) RotateToken(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*WithToken, error) {
	gateway, err := s.scoped(ctx, actor, id, ActionIssueToken)
	if err != nil {
		return nil, err
	}
	if err := gateway.AssertSelfHosted(models.ActionGivenAToken); err != nil {
		return nil, err
	}
	gateway.RotateToken()
	rotated, err := s.deps.Gateways.Save(ctx, gateway)
	if err != nil {
		return nil, err
	}
	if rotated == nil {
		return nil, notFound(id)
	}
	return s.withToken(rotated)
}

// RevokeAccess bumps tokenVersion, which invalidates the JWT the gateway holds, and drops its unused enrollment
// token in the same transaction so it cannot enroll again.
func (s *Service) RevokeAccess(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Gateway, error) {
	gateway, err := s.scoped(ctx, actor, id, ActionRevoke)
	if err != nil {
		return nil, err
	}
	if err := gateway.AssertSelfHosted(models.ActionRevoked); err != nil {
		return nil, err
	}
	hasMethod, err := s.deps.AuthMethods.HasMethod(ctx, id)
	if err != nil {
		return nil, err
	}
	if !hasMethod {
		return nil, errutil.NotFound("MCP gateway has no auth method configured")
	}
	gateway.RevokeAccess()
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := s.deps.AuthMethodsTx(tx).DropPendingTokens(ctx, id); err != nil {
			return err
		}
		_, err := st.Gateways.Save(ctx, gateway)
		return err
	})
	if err != nil {
		return nil, err
	}
	return gateway, nil
}

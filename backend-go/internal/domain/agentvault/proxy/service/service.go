// Package service holds the admin use cases of Agent Vault proxies: list, CA download, create, settings,
// token rotation, revoke and delete. Spec: backend/src/ee/services/agent-vault-proxy/agent-vault-proxy-service.ts.
package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxy/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a ProjectPermissionAgentVaultProxyActions value on the agent-vault-proxies subject.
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

// Permission resolves the actor's proxy actions in an Agent Vault project. It fails with the permission
// service's error (ProjectMembershipNotFound for a non-member).
type Permission interface {
	ProxyActions(ctx context.Context, actor *auth.Identity, projectID string) (Actions, error)
}

// Projects finds the Agent Vault project a request acts on.
type Projects interface {
	// Resolve returns the org's project with that id, or its original project when projectID is nil.
	Resolve(ctx context.Context, orgID string, projectID *string) (string, error)
	// ProjectOfProxy returns the live Agent Vault project of the org holding the proxy, "" when none does.
	ProjectOfProxy(ctx context.Context, orgID string, proxyID uuid.UUID) (string, error)
}

// AuthMethods reads the proxy's resource auth binding.
type AuthMethods interface {
	HasMethod(ctx context.Context, proxyID uuid.UUID) (bool, error)
}

// AuthMethodsTx writes the proxy's resource auth binding in the proxy's transaction.
type AuthMethodsTx interface {
	BindToken(ctx context.Context, proxyID uuid.UUID) error
	DropPendingTokens(ctx context.Context, proxyID uuid.UUID) error
}

// Tokens signs the proxy's access token.
type Tokens interface {
	IssueProxyToken(proxyID uuid.UUID, orgID string, tokenVersion int) (string, error)
}

// Keys seals a CA private key with the project's data key.
type Keys interface {
	SealRootCaKey(ctx context.Context, projectID string, privateKeyPEM []byte) ([]byte, error)
}

type Stores struct {
	Proxies store.Store
}

type Deps struct {
	Tx            pgtx.Runner[Stores]
	Proxies       store.Store
	Projects      Projects
	Permission    Permission
	AuthMethods   AuthMethods
	AuthMethodsTx func(tx *pgtx.Tx) AuthMethodsTx
	Tokens        Tokens
	Keys          Keys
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

func forbidden(action Action) error {
	return errutil.PermissionDenied(string(action), permissionSubject, []any{})
}

func proxyNotFound(id uuid.UUID) error {
	return errutil.NotFound("Proxy with ID '%s' not found", id)
}

func isMembershipNotFound(err error) bool {
	var apiErr *errutil.Error
	return errors.As(err, &apiErr) && apiErr.Name == "ProjectMembershipNotFound"
}

func (s *Service) authorize(ctx context.Context, actor *auth.Identity, projectID string, action Action) (Actions, error) {
	actions, err := s.deps.Permission.ProxyActions(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !actions[action] {
		return nil, forbidden(action)
	}
	return actions, nil
}

// scoped is a proxy addressed by id: another org, a deleted project, a project the actor is not a member of
// and a missing row all read as the proxy's own 404, never as a 403 that would confirm the id exists.
func (s *Service) scoped(ctx context.Context, actor *auth.Identity, proxyID uuid.UUID, action Action) (*models.Proxy, error) {
	projectID, err := s.deps.Projects.ProjectOfProxy(ctx, actor.OrgID.String(), proxyID)
	if err != nil {
		return nil, err
	}
	if projectID == "" {
		return nil, proxyNotFound(proxyID)
	}
	if _, err := s.authorize(ctx, actor, projectID, action); err != nil {
		if isMembershipNotFound(err) {
			return nil, proxyNotFound(proxyID)
		}
		return nil, err
	}
	// Primary: the project lookup above read the primary, and a proxy created a moment ago may not be on a replica.
	proxy, err := s.deps.Proxies.FindInProject(ctx, proxyID, projectID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if proxy == nil {
		return nil, proxyNotFound(proxyID)
	}
	return proxy, nil
}

type ListInput struct {
	ProjectID  *string
	Search     string
	OrderBy    store.OrderBy
	Descending bool
	Limit      int
	Offset     int
}

type ListResult struct {
	Proxies []*models.Proxy
	Total   int
	// ShowsSettings: whoever can change a proxy's settings sees them; everyone else gets the member view.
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
	proxies, total, err := s.deps.Proxies.List(ctx, store.ListFilter{
		ProjectID: projectID, Search: in.Search, OrderBy: in.OrderBy, Descending: in.Descending, Limit: in.Limit, Offset: in.Offset,
	})
	if err != nil {
		return nil, err
	}
	return &ListResult{Proxies: proxies, Total: total, ShowsSettings: actions[ActionEdit]}, nil
}

type Ca struct {
	Certificate string
	Fingerprint string
	ExpiresAt   time.Time
}

// GetCa hands out the CA Infisical holds. A proxy started with its own CA reports only that CA's fingerprint, so
// the certificate held is not the one it serves and can't be handed out as if it were.
func (s *Service) GetCa(ctx context.Context, actor *auth.Identity, proxyID uuid.UUID) (*models.Proxy, *Ca, error) {
	proxy, err := s.scoped(ctx, actor, proxyID, ActionRead)
	if err != nil {
		return nil, nil, err
	}
	certificate := proxy.RootCaCertificate()
	if certificate == nil {
		if proxy.RootCaFingerprint() != nil {
			return nil, nil, errutil.Conflict("Proxy '%s' was set up before Infisical stored its certificate authority, so it serves the ca.crt in its data directory. To manage the CA from Infisical, rotate the proxy token and restart the proxy with it.", proxy.Name())
		}
		return nil, nil, errutil.Conflict("Proxy '%s' has no certificate authority yet. Rotate its proxy token, then start the proxy with the new token.", proxy.Name())
	}
	held, err := models.ReadRootCa(*certificate)
	if err != nil {
		return nil, nil, errutil.InternalServer("Failed to read the proxy's certificate authority").WithErrf("proxy.GetCa(proxyId=%s): %w", proxyID, err)
	}
	if proxy.ServesOwnCa(held.Fingerprint) {
		return nil, nil, errutil.Conflict("Proxy '%s' serves its own certificate authority. Use the certificate you passed to it with --ca-cert.", proxy.Name())
	}
	return proxy, &Ca{Certificate: *certificate, Fingerprint: held.Fingerprint, ExpiresAt: held.ExpiresAt}, nil
}

func (s *Service) newRootCa(ctx context.Context, projectID string) (models.RootCa, error) {
	generated, err := models.GenerateRootCa(s.deps.Now())
	if err != nil {
		return models.RootCa{}, errutil.InternalServer("Failed to create the proxy's certificate authority").WithErrf("proxy.newRootCa: %w", err)
	}
	sealed, err := s.deps.Keys.SealRootCaKey(ctx, projectID, []byte(generated.PrivateKeyPEM))
	if err != nil {
		return models.RootCa{}, err
	}
	return models.RootCa{
		Certificate: generated.Certificate, EncryptedPrivateKey: sealed, Fingerprint: generated.Fingerprint, ExpiresAt: generated.ExpiresAt,
	}, nil
}

func nameTaken(name string) error {
	return errutil.BadRequest("%s", models.NameTakenMessage(models.TypeProxy, name))
}

type CreateInput struct {
	ProjectID   *string
	Name        string
	Description *string
	Settings    models.Settings
}

// WithToken is a proxy and the only copy of its new token.
type WithToken struct {
	Proxy *models.Proxy
	Token string
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*WithToken, error) {
	projectID, err := s.deps.Projects.Resolve(ctx, actor.OrgID.String(), in.ProjectID)
	if err != nil {
		return nil, err
	}
	if _, err := s.authorize(ctx, actor, projectID, ActionCreate); err != nil {
		return nil, err
	}
	existing, err := s.deps.Proxies.FindByName(ctx, projectID, in.Name)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, nameTaken(in.Name)
	}
	ca, err := s.newRootCa(ctx, projectID)
	if err != nil {
		return nil, err
	}
	proxy, err := models.NewProxy(projectID, in.Name, in.Description, in.Settings, ca)
	if err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	var created *models.Proxy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Proxies.LockProjectForCreate(ctx, projectID); err != nil {
			return err
		}
		count, err := st.Proxies.CountByProject(ctx, projectID)
		if err != nil {
			return err
		}
		if count >= models.MaxPerProject {
			return errutil.BadRequest("%s", models.LimitReachedMessage())
		}
		if created, err = st.Proxies.Create(ctx, proxy); err != nil {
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

func (s *Service) withToken(proxy *models.Proxy) (*WithToken, error) {
	token, err := s.deps.Tokens.IssueProxyToken(proxy.ID(), proxy.OrgID(), proxy.TokenVersion())
	if err != nil {
		return nil, err
	}
	return &WithToken{Proxy: proxy, Token: token}, nil
}

// RotateToken bumps tokenVersion and swaps the CA in one UPDATE, so no token ever pairs with the wrong CA.
func (s *Service) RotateToken(ctx context.Context, actor *auth.Identity, proxyID uuid.UUID) (*WithToken, error) {
	proxy, err := s.scoped(ctx, actor, proxyID, ActionIssueToken)
	if err != nil {
		return nil, err
	}
	ca, err := s.newRootCa(ctx, proxy.ProjectID())
	if err != nil {
		return nil, err
	}
	servesOwnCa := false
	if held := proxy.RootCaCertificate(); held != nil {
		current, err := models.ReadRootCa(*held)
		if err != nil {
			return nil, errutil.InternalServer("Failed to read the proxy's certificate authority").WithErrf("proxy.RotateToken(proxyId=%s): %w", proxyID, err)
		}
		servesOwnCa = proxy.ServesOwnCa(current.Fingerprint)
	}
	proxy.RotateToken(ca, servesOwnCa)
	var rotated *models.Proxy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		rotated, err = st.Proxies.Save(ctx, proxy)
		return err
	})
	if err != nil {
		return nil, err
	}
	if rotated == nil {
		return nil, proxyNotFound(proxyID)
	}
	return s.withToken(rotated)
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, proxyID uuid.UUID, update models.Update) (*models.Proxy, error) {
	proxy, err := s.scoped(ctx, actor, proxyID, ActionEdit)
	if err != nil {
		return nil, err
	}
	if update.Name != nil && *update.Name != proxy.Name() {
		existing, err := s.deps.Proxies.FindByName(ctx, proxy.ProjectID(), *update.Name)
		if err != nil {
			return nil, err
		}
		if existing != nil {
			return nil, nameTaken(*update.Name)
		}
	}
	if err := proxy.Apply(update); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	updated, err := s.deps.Proxies.Save(ctx, proxy)
	if errors.Is(err, store.ErrNameTaken) {
		return nil, nameTaken(proxy.Name())
	}
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, proxyNotFound(proxyID)
	}
	return updated, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, proxyID uuid.UUID) (*models.Proxy, error) {
	proxy, err := s.scoped(ctx, actor, proxyID, ActionDelete)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Proxies.Delete(ctx, proxy.ID()); err != nil {
		return nil, err
	}
	return proxy, nil
}

// RevokeAccess bumps tokenVersion, which invalidates the JWT the proxy holds, and drops its unused enrollment
// token in the same transaction so it cannot enroll again.
func (s *Service) RevokeAccess(ctx context.Context, actor *auth.Identity, proxyID uuid.UUID) (*models.Proxy, error) {
	proxy, err := s.scoped(ctx, actor, proxyID, ActionRevoke)
	if err != nil {
		return nil, err
	}
	hasMethod, err := s.deps.AuthMethods.HasMethod(ctx, proxy.ID())
	if err != nil {
		return nil, err
	}
	if !hasMethod {
		return nil, errutil.NotFound("Agent Vault proxy has no auth method configured")
	}
	proxy.RevokeAccess()
	var revoked *models.Proxy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := s.deps.AuthMethodsTx(tx).DropPendingTokens(ctx, proxy.ID()); err != nil {
			return err
		}
		revoked, err = st.Proxies.Save(ctx, proxy)
		return err
	})
	if err != nil {
		return nil, err
	}
	if revoked == nil {
		return nil, proxyNotFound(proxyID)
	}
	return revoked, nil
}


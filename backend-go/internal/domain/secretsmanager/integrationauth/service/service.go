// Package service holds the use cases of integration authorizations: read, create from an access
// token, update, duplicate a GitHub App authorization, and delete.
//
// Spec: backend/src/services/integration-auth/integration-auth-service.ts.
package service

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
)

// Action is a project permission action on the integrations subject.
type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

type Permission interface {
	// AssertIntegrations checks the actor's Secret Manager permission in the project.
	AssertIntegrations(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

// Sealer encrypts a credential for one project.
type Sealer interface {
	Seal(plaintext string) (models.Sealed, error)
}

type Keys interface {
	// ProjectSealer returns the project's KMS sealer on the v3 bridge and its bot key sealer otherwise.
	ProjectSealer(ctx context.Context, projectID string) (Sealer, error)
}

type Limits interface {
	ForOrg(ctx context.Context, orgID uuid.UUID) (limits.Limits, error)
}

type URLs interface {
	// AssertURLAllowed refuses a URL resolving to an internal address.
	AssertURLAllowed(ctx context.Context, raw string) error
}

// OAuthClients are the instance's OAuth client settings shown in the integration options.
type OAuthClients struct {
	HerokuID, NetlifyID, GitHubID, AzureID, GitLabID, GCPSecretManagerID, BitbucketID string
	VercelSlug, GitHubAppSlug                                                         string
}

type Deps struct {
	Store      store.Store
	Permission Permission
	Keys       Keys
	Limits     Limits
	URLs       URLs
	Clients    OAuthClients
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// Credentials are the secrets given on create or update.
type Credentials struct {
	AccessID     string
	AccessToken  string
	AWSRoleARN   string
	RefreshToken string
}

func (c Credentials) any() bool { return c.AccessID != "" || c.AccessToken != "" || c.AWSRoleARN != "" }

func (s *Service) find(ctx context.Context, id, notFound string) (*models.IntegrationAuth, error) {
	a, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if a == nil {
		return nil, errutil.NotFound(notFound, id)
	}
	return a, nil
}

const authNotFound = "Integration auth with ID '%s' not found"

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id string) (*models.IntegrationAuth, error) {
	a, err := s.find(ctx, id, authNotFound)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, a.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	return a, nil
}

func (s *Service) assertCanAdd(ctx context.Context, actor *auth.Identity, projectID string) error {
	l, err := s.deps.Limits.ForOrg(ctx, actor.OrgID)
	if err != nil {
		return err
	}
	if _, capped := l.Max(limitName); !capped {
		return nil
	}
	used, err := s.deps.Store.CountByProject(ctx, projectID)
	if err != nil {
		return err
	}
	return l.AssertWithin(limits.Check{Limit: limitName, Used: used, Describe: func(max int) string {
		return fmt.Sprintf("Project already has the maximum of %d integration authorizations. Delete integrations you no longer use before connecting another.", max)
	}})
}

var limitName = string(licensemodels.ResourceIntegrationAuthsPerProject)

func (s *Service) checkURL(ctx context.Context, url *string) error {
	if url == nil || *url == "" {
		return nil
	}
	return s.deps.URLs.AssertURLAllowed(ctx, *url)
}

// seal applies creds to a with the project's sealer, as the TS service does: a refresh token is
// exchanged with the provider, otherwise each given credential is sealed.
func (s *Service) seal(ctx context.Context, a *models.IntegrationAuth, creds Credentials) error {
	sealer, err := s.deps.Keys.ProjectSealer(ctx, a.ProjectID)
	if err != nil {
		return err
	}
	if creds.RefreshToken != "" {
		// TODO(port): legacy-integrations-migration — exchangeRefresh calls each provider's OAuth token endpoint.
		return errutil.NotImplemented("Exchanging an integration refresh token is not yet supported by this server")
	}
	if !creds.any() {
		return nil
	}
	for _, c := range []struct {
		value string
		set   func(models.Sealed)
	}{
		{creds.AccessToken, a.SetAccessToken},
		{creds.AccessID, a.SetAccessID},
		{creds.AWSRoleARN, a.SetAWSRoleARN},
	} {
		if c.value == "" {
			continue
		}
		sealed, err := sealer.Seal(c.value)
		if err != nil {
			return err
		}
		c.set(sealed)
	}
	return nil
}

type CreateInput struct {
	ProjectID   string
	Integration string
	Namespace   *string
	URL         *string
	Credentials Credentials
}

// CreateFromToken authorizes an integration with credentials the user pasted.
func (s *Service) CreateFromToken(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.IntegrationAuth, error) {
	kind, ok := models.ParseKind(in.Integration)
	if !ok {
		return nil, errutil.BadRequest("Invalid integration")
	}
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, in.ProjectID, ActionCreate); err != nil {
		return nil, err
	}
	if err := s.checkURL(ctx, in.URL); err != nil {
		return nil, err
	}
	if err := s.assertCanAdd(ctx, actor, in.ProjectID); err != nil {
		return nil, err
	}
	a := models.NewIntegrationAuth(in.ProjectID, models.Target{Kind: kind, Namespace: in.Namespace, URL: in.URL})
	if err := s.seal(ctx, a, in.Credentials); err != nil {
		return nil, err
	}
	return s.deps.Store.Create(ctx, a)
}

type UpdateInput struct {
	ID string
	// Integration keeps the stored integration when empty.
	Integration models.Kind
	Namespace   *string
	URL         *string
	Credentials Credentials
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*models.IntegrationAuth, error) {
	a, err := s.find(ctx, in.ID, "Integration auth with id %s not found.")
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, a.ProjectID, ActionEdit); err != nil {
		return nil, err
	}
	kind := in.Integration
	if kind == "" {
		kind = models.Kind(a.Integration)
	}
	if err := s.checkURL(ctx, in.URL); err != nil {
		return nil, err
	}
	a.Retarget(models.Target{Kind: kind, Namespace: in.Namespace, URL: in.URL})
	if err := s.seal(ctx, a, in.Credentials); err != nil {
		return nil, err
	}
	saved, err := s.deps.Store.Save(ctx, a)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, errutil.NotFound("Integration auth with id %s not found.", in.ID)
	}
	return saved, nil
}

// Duplicate copies a GitHub App authorization into another project.
func (s *Service) Duplicate(ctx context.Context, actor *auth.Identity, id, projectID string) (*models.IntegrationAuth, error) {
	a, err := s.find(ctx, id, authNotFound)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, a.ProjectID, ActionCreate); err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, projectID, ActionCreate); err != nil {
		return nil, err
	}
	if err := s.assertCanAdd(ctx, actor, projectID); err != nil {
		return nil, err
	}
	return s.deps.Store.Create(ctx, a.CopyTo(projectID))
}

// Delete removes an authorization and every integration using it.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id string) (*models.IntegrationAuth, error) {
	a, err := s.find(ctx, id, authNotFound)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, a.ProjectID, ActionDelete); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.Delete(ctx, a.ID)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound(authNotFound, a.ID)
	}
	return deleted, nil
}

// DeleteByIntegration removes every authorization of one integration in a project.
func (s *Service) DeleteByIntegration(ctx context.Context, actor *auth.Identity, projectID, integration string) ([]models.IntegrationAuth, error) {
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, projectID, ActionDelete); err != nil {
		return nil, err
	}
	return s.deps.Store.DeleteByIntegration(ctx, projectID, integration)
}

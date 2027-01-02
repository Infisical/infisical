package service

import (
	"context"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type GitHubRegistrationClient interface {
	Exchange(context.Context, *models.GitHubManifestRecord, string) (*registry.ConvertedGitHubApp, error)
	Uninstall(context.Context, *registry.GitHubUninstall) error
}

type GitHubManifestSigner interface {
	Sign(*models.GitHubManifestState) (string, error)
	Verify(string) (models.GitHubManifestState, error)
}

type GitHubManifestActors interface {
	ManifestActor(context.Context, uuid.UUID, uuid.UUID, auth.ActorAuthMethod) (*auth.Identity, error)
}

type GitHubManifestClaims interface {
	ClaimState(context.Context, uuid.UUID, time.Duration) (bool, error)
	ReleaseState(context.Context, uuid.UUID) error
	ClaimName(context.Context, models.Scope, string) (bool, error)
	ReleaseName(context.Context, models.Scope, string) error
}

type GitHubConnectionCounts interface {
	CountConnectionsPerGitHubApp(context.Context, uuid.UUID) (map[uuid.UUID]int, error)
}

type GitHubAppStores struct {
	Apps   store.GitHubAppStore
	Counts GitHubConnectionCounts
}

type GitHubAppsDeps struct {
	Permission  Permission
	Gateways    Gateways
	Plan        Plan
	Cipher      Cipher
	Stores      GitHubAppStores
	Tx          pgtx.Runner[GitHubAppStores]
	Credentials *GitHubAppCredentialsService
	Signer      GitHubManifestSigner
	Actors      GitHubManifestActors
	Claims      GitHubManifestClaims
	Client      GitHubRegistrationClient
	SiteURL     string
	Cloud       bool
}

type GitHubAppsService struct {
	deps   *GitHubAppsDeps
	logger *slog.Logger
}

func NewGitHubAppsService(logger *slog.Logger, deps *GitHubAppsDeps) *GitHubAppsService {
	return &GitHubAppsService{deps: deps, logger: logger}
}

type GitHubAppSummary struct {
	ID                    *uuid.UUID
	Scope                 models.Scope
	Name, AppID, Slug     string
	ClientID, Owner, Host *string
	InstanceType          *models.GitHubInstanceType
	Count                 int
	CreatedAt, UpdatedAt  *time.Time
}

func gitHubAppSummary(app *models.GitHubApp, count int) GitHubAppSummary {
	r := app.Record()
	return GitHubAppSummary{ID: &r.ID, Scope: r.Scope, Name: r.Name, AppID: r.AppID, Slug: r.Slug, ClientID: &r.ClientID,
		Owner: r.Owner, Host: r.Host, InstanceType: &r.InstanceType, Count: count, CreatedAt: &r.CreatedAt, UpdatedAt: &r.UpdatedAt}
}

func (s *GitHubAppsService) assert(ctx context.Context, actor *auth.Identity, scope models.Scope, action Action) error {
	checker, err := connectionChecker(ctx, s.deps.Permission, actor, scope, nil)
	if err != nil {
		return err
	}
	return checker.Assert(action, "")
}

func (s *GitHubAppsService) List(ctx context.Context, actor *auth.Identity, projectID string) ([]GitHubAppSummary, error) {
	org := models.Scope{OrgID: actor.OrgID}
	project := models.Scope{OrgID: actor.OrgID, ProjectID: projectID}
	if err := s.assert(ctx, actor, project, ActionRead); err != nil {
		return nil, err
	}
	includeOrg := true
	if projectID != "" {
		checker, err := s.deps.Permission.Org(ctx, actor, org.OrgID)
		if err != nil {
			return nil, err
		}
		includeOrg = checker.Can(ActionConnect, "")
	}
	var apps []*models.GitHubApp
	if includeOrg {
		var err error
		apps, err = s.deps.Stores.Apps.ListByScope(ctx, org)
		if err != nil {
			return nil, err
		}
	}
	if projectID != "" {
		projectApps, err := s.deps.Stores.Apps.ListByScope(ctx, project)
		if err != nil {
			return nil, err
		}
		apps = append(apps, projectApps...)
	}
	counts, err := s.deps.Stores.Counts.CountConnectionsPerGitHubApp(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	instance, err := s.deps.Credentials.FindInstanceApp(ctx)
	if err != nil {
		return nil, err
	}
	result := make([]GitHubAppSummary, 0, len(apps)+1)
	if instance != nil {
		var clientID *string
		if instance.ClientID != "" {
			clientID = &instance.ClientID
		}
		result = append(result, GitHubAppSummary{Scope: org, Name: instance.Slug, Slug: instance.Slug, AppID: instance.AppID,
			ClientID: clientID, Host: instance.Host, Count: counts[uuid.Nil]})
	}
	for _, app := range apps {
		result = append(result, gitHubAppSummary(app, counts[app.ID()]))
	}
	return result, nil
}

func (s *GitHubAppsService) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*GitHubAppSummary, error) {
	missing := errutil.NotFound("GitHub App with id %s not found in this organization.", id)
	app, err := s.deps.Stores.Apps.FindByID(ctx, id, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if app == nil {
		return nil, missing
	}
	if err := s.assert(ctx, actor, app.Scope(), ActionDelete); err != nil {
		return nil, err
	}
	var deleted *models.GitHubApp
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st GitHubAppStores, _ *pgtx.Tx) error {
		locked, err := st.Apps.LockForUpdate(ctx, id, actor.OrgID)
		if err != nil {
			return err
		}
		if locked == nil {
			return missing
		}
		counts, err := st.Counts.CountConnectionsPerGitHubApp(ctx, actor.OrgID)
		if err != nil {
			return err
		}
		if err := locked.AssertDeletable(counts[id]); err != nil {
			return err
		}
		if err := st.Apps.Delete(ctx, locked); err != nil {
			return err
		}
		deleted = locked
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.uninstall(ctx, deleted)
	return new(gitHubAppSummary(deleted, 0)), nil
}

func (s *GitHubAppsService) uninstall(ctx context.Context, app *models.GitHubApp) {
	creds, err := s.deps.Credentials.CredentialsOf(ctx, app)
	if err == nil {
		in := &registry.GitHubUninstall{AppID: creds.AppID, PrivateKey: creds.PrivateKey, InstanceType: creds.InstanceType}
		if creds.Host != nil {
			in.Host = *creds.Host
		}
		err = s.deps.Client.Uninstall(ctx, in)
	}
	if err != nil {
		s.logger.WarnContext(ctx, "Could not uninstall GitHub App installations", slog.String("gitHubAppId", app.ID().String()))
	}
}

type GitHubManifestInitiation struct {
	State     string
	Manifest  map[string]any
	ActionURL string
}

func (s *GitHubAppsService) Initiate(ctx context.Context, actor *auth.Identity, in *models.GitHubManifestRecord) (*GitHubManifestInitiation, error) {
	r := *in
	r.Scope.OrgID = actor.OrgID
	if err := s.assert(ctx, actor, r.Scope, ActionCreate); err != nil {
		return nil, err
	}
	if err := registry.AssertGitHubHostAllowed(r.GitHubHost, s.deps.Cloud); err != nil {
		return nil, err
	}
	if err := s.assertGateway(ctx, actor, &r); err != nil {
		return nil, err
	}
	if err := s.assertNameFree(ctx, r.Scope, r.Name); err != nil {
		return nil, err
	}
	if s.deps.SiteURL == "" {
		return nil, errutil.BadRequest("SITE_URL is not configured. Please set it in your environment to use GitHub App manifest creation.")
	}
	r.ActorID, r.ActorType = actor.ActorID.String(), string(actor.Actor)
	if actor.AuthMethod != "" {
		r.AuthMethod = new(string(actor.AuthMethod))
	}
	state := models.NewGitHubManifestState(&r)
	token, err := s.deps.Signer.Sign(&state)
	if err != nil {
		return nil, err
	}
	manifest, actionURL := registry.GitHubAppRegistration(&r, s.deps.SiteURL)
	return &GitHubManifestInitiation{State: token, Manifest: manifest, ActionURL: actionURL}, nil
}

func (s *GitHubAppsService) assertGateway(ctx context.Context, actor *auth.Identity, r *models.GitHubManifestRecord) error {
	if r.GatewayID != nil {
		features, err := s.deps.Plan.Features(ctx, actor.OrgID)
		if err != nil {
			return err
		}
		if !features.Gateway {
			return errutil.BadRequest("%s", gatewayPlanMessage)
		}
		checker, err := s.deps.Permission.Org(ctx, actor, actor.OrgID)
		if err != nil {
			return err
		}
		if err := checker.AssertAttachGateways(); err != nil {
			return err
		}
		return s.deps.Gateways.AssertAttachable(ctx, *r.GatewayID, actor.OrgID)
	}
	if r.GatewayPoolID != nil {
		return s.deps.Gateways.AssertPoolAttachable(ctx, actor, *r.GatewayPoolID, actor.OrgID)
	}
	return nil
}

func (s *GitHubAppsService) assertNameFree(ctx context.Context, scope models.Scope, name string) error {
	app, err := s.deps.Stores.Apps.FindByName(ctx, scope, name)
	if err != nil {
		return err
	}
	if app != nil {
		return models.GitHubAppNameTaken(name, scope, "")
	}
	return nil
}

type GitHubManifestCallback struct {
	Redirect string
	App      GitHubAppSummary
	Actor    *auth.Identity
}

func (s *GitHubAppsService) Callback(ctx context.Context, code, token string) (*GitHubManifestCallback, error) {
	if s.deps.SiteURL == "" {
		return nil, errutil.BadRequest("SITE_URL is not configured.")
	}
	state, err := s.deps.Signer.Verify(token)
	if err != nil {
		return nil, err
	}
	r := state.Record()
	claimed, err := s.deps.Claims.ClaimState(ctx, r.ID, state.Remaining(time.Now()))
	if err != nil {
		return nil, err
	}
	if !claimed {
		return nil, errutil.BadRequest("This GitHub manifest registration link has already been used. Please try again.")
	}
	actor, converted, err := s.exchange(ctx, &r, code)
	if err != nil {
		if releaseErr := s.deps.Claims.ReleaseState(ctx, r.ID); releaseErr != nil {
			s.logger.WarnContext(ctx, "Could not release GitHub manifest state claim")
		}
		return nil, err
	}
	app, err := s.storeConverted(ctx, &r, converted)
	s.releaseName(ctx, &r)
	if err != nil {
		s.logger.ErrorContext(ctx, "Could not store GitHub App after manifest conversion",
			slog.String("orgId", r.Scope.OrgID.String()), slog.Int64("appId", converted.ID), slog.String("slug", converted.Slug))
		return nil, err
	}
	redirect, err := url.Parse(s.deps.SiteURL + "/organizations/" + r.Scope.OrgID.String() + "/app-connections/github/manifest/callback")
	if err != nil {
		return nil, err
	}
	summary := gitHubAppSummary(app, 0)
	params := []string{
		"gitHubAppId=" + app.ID().String(), "slug=" + githubCallbackParam(summary.Slug),
		"installState=" + githubCallbackParam(r.InstallState), "instanceType=" + githubCallbackParam(string(r.InstanceType)),
	}
	if r.GitHubHost != "" {
		params = append(params, "host="+githubCallbackParam(r.GitHubHost))
	}
	redirect.RawQuery = strings.Join(params, "&")
	return &GitHubManifestCallback{Redirect: redirect.String(), App: summary, Actor: actor}, nil
}

func githubCallbackParam(value string) string {
	return strings.NewReplacer("~", "%7E", "%2A", "*").Replace(url.QueryEscape(value))
}

func (s *GitHubAppsService) exchange(ctx context.Context, r *models.GitHubManifestRecord, code string) (*auth.Identity, *registry.ConvertedGitHubApp, error) {
	id, err := uuid.Parse(r.ActorID)
	if r.ActorType != string(auth.ActorTypeUser) || err != nil {
		return nil, nil, errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	var authMethod auth.ActorAuthMethod
	if r.AuthMethod != nil {
		authMethod = auth.ActorAuthMethod(*r.AuthMethod)
	}
	actor, err := s.deps.Actors.ManifestActor(ctx, id, r.Scope.OrgID, authMethod)
	if err != nil {
		return nil, nil, err
	}
	if actor == nil {
		return nil, nil, errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	if err := s.assert(ctx, actor, r.Scope, ActionCreate); err != nil {
		return nil, nil, err
	}
	if err := s.assertNameFree(ctx, r.Scope, r.Name); err != nil {
		return nil, nil, err
	}
	if err := registry.AssertGitHubHostAllowed(r.GitHubHost, s.deps.Cloud); err != nil {
		return nil, nil, err
	}
	claimed, err := s.deps.Claims.ClaimName(ctx, r.Scope, r.Name)
	if err != nil {
		return nil, nil, err
	}
	if !claimed {
		return nil, nil, models.GitHubAppNameBeingRegistered(r.Name, r.Scope)
	}
	app, err := s.deps.Client.Exchange(ctx, r, code)
	if err != nil {
		s.releaseName(ctx, r)
		return nil, nil, err
	}
	return actor, app, nil
}

func (s *GitHubAppsService) releaseName(ctx context.Context, r *models.GitHubManifestRecord) {
	if err := s.deps.Claims.ReleaseName(ctx, r.Scope, r.Name); err != nil {
		s.logger.WarnContext(ctx, "Could not release GitHub manifest app name lock", slog.String("orgId", r.Scope.OrgID.String()))
	}
}

func (s *GitHubAppsService) storeConverted(ctx context.Context, r *models.GitHubManifestRecord, converted *registry.ConvertedGitHubApp) (*models.GitHubApp, error) {
	cipher := s.deps.Cipher
	clientSecret, err := cipher.Encrypt(ctx, r.Scope, []byte(converted.ClientSecret))
	if err != nil {
		return nil, err
	}
	privateKey, err := cipher.Encrypt(ctx, r.Scope, []byte(converted.PrivateKey))
	if err != nil {
		return nil, err
	}
	var owner *string
	if converted.Owner != nil {
		owner = converted.Owner.Login
	}
	app := models.NewGitHubApp(&models.GitHubAppRecord{
		Scope: r.Scope, Name: r.Name, AppID: strconv.FormatInt(converted.ID, 10), Slug: converted.Slug,
		ClientID: converted.ClientID, Owner: owner, Host: &r.GitHubHost, InstanceType: r.InstanceType,
		EncryptedClientSecret: clientSecret, EncryptedPrivateKey: privateKey,
	}, r.GitHubOrg)
	saved, err := s.deps.Stores.Apps.InsertIfNameFree(ctx, app)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, models.GitHubAppNameTaken(r.Name, r.Scope, converted.HTMLURL)
	}
	return saved, nil
}

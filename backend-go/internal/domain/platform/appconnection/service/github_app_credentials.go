package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const gitHubAppEnvPrefix = "INF_APP_CONNECTION_GITHUB_APP_"

type GitHubAppFinder interface {
	FindByID(context.Context, uuid.UUID, uuid.UUID) (*models.GitHubApp, error)
}

type GitHubAppCredentials = registry.GitHubAppCredentials

type GitHubAppCredentialsService struct {
	apps   GitHubAppFinder
	cipher Cipher
	env    GitHubAppEnv
	prefix string
}

type GitHubAppEnv func(context.Context, string) (map[string]string, error)

func NewGitHubAppCredentialsService(apps GitHubAppFinder, cipher Cipher, env GitHubAppEnv) *GitHubAppCredentialsService {
	return &GitHubAppCredentialsService{apps: apps, cipher: cipher, env: env, prefix: gitHubAppEnvPrefix}
}

func (s *GitHubAppCredentialsService) RadarCredentials() *GitHubAppCredentialsService {
	return &GitHubAppCredentialsService{apps: s.apps, cipher: s.cipher, env: s.env, prefix: "INF_APP_CONNECTION_GITHUB_RADAR_APP_"}
}

type ResolveGitHubApp struct {
	ID    *uuid.UUID
	OrgID uuid.UUID
	// Nil means an internal unscoped call. An org connection passes a pointer to the empty string.
	ProjectID *string
}

func (s *GitHubAppCredentialsService) ResolveCredentials(ctx context.Context, in ResolveGitHubApp) (*GitHubAppCredentials, error) {
	if in.ID != nil {
		app, err := s.apps.FindByID(ctx, *in.ID, in.OrgID)
		if err != nil {
			return nil, err
		}
		if app == nil {
			project := ""
			if in.ProjectID != nil {
				project = *in.ProjectID
			}
			return nil, models.GitHubAppNotUsable(*in.ID, project)
		}
		if err := app.AssertUsableFrom(in.ProjectID); err != nil {
			return nil, err
		}
		return s.CredentialsOf(ctx, app)
	}
	env, err := s.env(ctx, s.prefix)
	if err != nil {
		return nil, err
	}
	var missing []string
	required := []string{"ID", "SLUG", "CLIENT_ID", "CLIENT_SECRET", "PRIVATE_KEY"}
	if s.prefix != gitHubAppEnvPrefix {
		required = []string{"ID", "PRIVATE_KEY"}
	}
	for _, suffix := range required {
		key := s.prefix + suffix
		if env[key] == "" {
			missing = append(missing, key)
		}
	}
	if len(missing) > 0 {
		return nil, errutil.InternalServer("GitHub App environment variables have not been configured. Missing: %s", strings.Join(missing, ", "))
	}
	out := instanceCredentials(env, s.prefix)
	if s.prefix != gitHubAppEnvPrefix {
		out.Host = nil
	}
	out.ClientSecret = env[s.prefix+"CLIENT_SECRET"]
	out.PrivateKey = env[s.prefix+"PRIVATE_KEY"]
	return out, nil
}

func (s *GitHubAppCredentialsService) FindInstanceApp(ctx context.Context) (*GitHubAppCredentials, error) {
	env, err := s.env(ctx, s.prefix)
	if err != nil {
		return nil, err
	}
	app := instanceCredentials(env, s.prefix)
	if app.AppID == "" || app.Slug == "" {
		return nil, nil //nolint:nilnil // default app is not configured
	}
	return app, nil
}

func instanceCredentials(env map[string]string, prefix string) *GitHubAppCredentials {
	return &GitHubAppCredentials{AppID: env[prefix+"ID"], Slug: env[prefix+"SLUG"],
		ClientID: env[prefix+"CLIENT_ID"], Host: optionalEnv(env, prefix+"HOST")}
}

func optionalEnv(env map[string]string, key string) *string {
	if value, ok := env[key]; ok {
		return &value
	}
	return nil
}

func (s *GitHubAppCredentialsService) CredentialsOf(ctx context.Context, app *models.GitHubApp) (*GitHubAppCredentials, error) {
	r := app.Record()
	secret, err := s.cipher.Decrypt(ctx, r.Scope, r.EncryptedClientSecret)
	if err != nil {
		return nil, err
	}
	key, err := s.cipher.Decrypt(ctx, r.Scope, r.EncryptedPrivateKey)
	if err != nil {
		return nil, err
	}
	return &GitHubAppCredentials{AppID: r.AppID, Slug: r.Slug, ClientID: r.ClientID, ClientSecret: string(secret),
		PrivateKey: string(key), Host: r.Host, InstanceType: r.InstanceType}, nil
}

func (s *GitHubAppCredentialsService) IsOrgApp(ctx context.Context, id string, orgID uuid.UUID) (bool, error) {
	appID, err := uuid.Parse(id)
	if err != nil {
		return false, nil //nolint:nilerr // malformed ID cannot identify an org app
	}
	app, err := s.apps.FindByID(ctx, appID, orgID)
	return app != nil && app.Scope().ProjectID == "", err
}

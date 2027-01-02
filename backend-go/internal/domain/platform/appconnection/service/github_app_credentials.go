package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const gitHubAppEnvPrefix = "INF_APP_CONNECTION_GITHUB_APP_"

type GitHubAppFinder interface {
	FindByID(context.Context, uuid.UUID, uuid.UUID) (*models.GitHubApp, error)
}

type GitHubAppCredentials struct {
	AppID, Slug, ClientID, ClientSecret, PrivateKey string
	Host                                            *string
	InstanceType                                    models.GitHubInstanceType
}

type GitHubAppCredentialsService struct {
	apps   GitHubAppFinder
	cipher Cipher
	env    GitHubAppEnv
}

type GitHubAppEnv func(context.Context, string) (map[string]string, error)

func NewGitHubAppCredentialsService(apps GitHubAppFinder, cipher Cipher, env GitHubAppEnv) *GitHubAppCredentialsService {
	return &GitHubAppCredentialsService{apps: apps, cipher: cipher, env: env}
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
	env, err := s.env(ctx, gitHubAppEnvPrefix)
	if err != nil {
		return nil, err
	}
	var missing []string
	for _, suffix := range []string{"ID", "SLUG", "CLIENT_ID", "CLIENT_SECRET", "PRIVATE_KEY"} {
		key := gitHubAppEnvPrefix + suffix
		if env[key] == "" {
			missing = append(missing, key)
		}
	}
	if len(missing) > 0 {
		return nil, errutil.InternalServer("GitHub App environment variables have not been configured. Missing: %s", strings.Join(missing, ", "))
	}
	out := instanceCredentials(env)
	out.ClientSecret = env[gitHubAppEnvPrefix+"CLIENT_SECRET"]
	out.PrivateKey = env[gitHubAppEnvPrefix+"PRIVATE_KEY"]
	return out, nil
}

func (s *GitHubAppCredentialsService) FindInstanceApp(ctx context.Context) (*GitHubAppCredentials, error) {
	env, err := s.env(ctx, gitHubAppEnvPrefix)
	if err != nil {
		return nil, err
	}
	app := instanceCredentials(env)
	if app.AppID == "" || app.Slug == "" {
		return nil, nil //nolint:nilnil // default app is not configured
	}
	return app, nil
}

func instanceCredentials(env map[string]string) *GitHubAppCredentials {
	return &GitHubAppCredentials{AppID: env[gitHubAppEnvPrefix+"ID"], Slug: env[gitHubAppEnvPrefix+"SLUG"],
		ClientID: env[gitHubAppEnvPrefix+"CLIENT_ID"], Host: optionalEnv(env, gitHubAppEnvPrefix+"HOST")}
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

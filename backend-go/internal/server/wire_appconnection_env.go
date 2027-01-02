package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"strings"

	"github.com/jackc/pgx/v5"

	appconnregistry "github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// overridableAppConnectionKeys are the INF_APP_CONNECTION_* settings an instance admin can override from
// the admin console. Other INF_APP_CONNECTION_* values (eg the shared Azure app) come from the process only.
var overridableAppConnectionKeys = map[string]bool{
	"INF_APP_CONNECTION_AWS_ACCESS_KEY_ID":                     true,
	"INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY":                 true,
	"INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID":     true,
	"INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET": true,
	"INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID":             true,
	"INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET":         true,
	"INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID":        true,
	"INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET":    true,
	"INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID":                true,
	"INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET":            true,
	"INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL":        true,
	"INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID":                  true,
	"INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET":              true,
	"INF_APP_CONNECTION_GITHUB_APP_SLUG":                       true,
	"INF_APP_CONNECTION_GITHUB_APP_ID":                         true,
	"INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY":                true,
	"INF_APP_CONNECTION_GITHUB_APP_HOST":                       true,
	"INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID":                true,
	"INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_SECRET":            true,
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID":            true,
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET":        true,
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG":                 true,
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_ID":                   true,
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY":          true,
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_WEBHOOK_SECRET":       true,
	"INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_ID":              true,
	"INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_SECRET":          true,
	"INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG":                   true,
	"INF_APP_CONNECTION_GITHUB_IAC_APP_ID":                     true,
	"INF_APP_CONNECTION_GITHUB_IAC_APP_PRIVATE_KEY":            true,
	"INF_APP_CONNECTION_GITHUB_IAC_APP_WEBHOOK_SECRET":         true,
	"INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID":                true,
	"INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET":            true,
	"INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID":                true,
	"INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET":            true,
	"INF_APP_CONNECTION_STRIPE_OAUTH_CLIENT_ID":                true,
	"INF_APP_CONNECTION_STRIPE_OAUTH_AUTHORIZE_URL":            true,
	"INF_APP_CONNECTION_STRIPE_SECRET_KEY":                     true,
}

type rootKeyDecrypter interface {
	Decrypt(ciphertext []byte) ([]byte, error)
}

// appConnectionInstanceEnv is the INF_APP_CONNECTION_* settings providers use for their own OAuth apps and
// instance credentials: the process env with the admin console's overrides on top.
// TODO(port): instance-config: read through getOverridableEnv once the instance config service is ported.
type appConnectionInstanceEnv struct {
	db      pg.DB
	rootKey rootKeyDecrypter
	logger  *slog.Logger
}

func (e *appConnectionInstanceEnv) AppConnectionEnv(ctx context.Context) (appconnregistry.Env, error) {
	values, err := e.withPrefix(ctx, "INF_APP_CONNECTION_")
	return appconnregistry.Env(values), err
}

func (e *appConnectionInstanceEnv) GitHubAppEnv(ctx context.Context, prefix string) (map[string]string, error) {
	return e.withPrefix(ctx, prefix)
}

func (e *appConnectionInstanceEnv) withPrefix(ctx context.Context, prefix string) (map[string]string, error) {
	env := make(map[string]string)
	for _, entry := range os.Environ() {
		name, value, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(name, prefix) {
			env[name] = value
		}
	}
	overrides, err := e.overrides(ctx)
	if err != nil {
		return nil, err
	}
	for name, value := range overrides {
		if strings.HasPrefix(name, prefix) {
			env[name] = value
		}
	}
	return env, nil
}

// overrides never fails on a stored value it cannot read: like the TS instance config, it logs and
// falls back to the process env.
func (e *appConnectionInstanceEnv) overrides(ctx context.Context) (map[string]string, error) {
	var encrypted []byte
	err := e.db.Replica().QueryRow(ctx,
		`SELECT "encryptedEnvOverrides" FROM super_admin WHERE id = '00000000-0000-0000-0000-000000000000'`,
	).Scan(&encrypted)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && len(encrypted) == 0) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load instance settings").WithErrf("appConnectionInstanceEnv.overrides: %w", err)
	}
	plaintext, err := e.rootKey.Decrypt(encrypted)
	if err != nil {
		e.logger.ErrorContext(ctx, "Failed to decrypt instance env overrides, using the process env", slog.Any("error", err))
		return nil, nil
	}
	overrides, err := parseAppConnectionOverrides(plaintext)
	if err != nil {
		e.logger.ErrorContext(ctx, "Failed to parse instance env overrides, using the process env", slog.Any("error", err))
		return nil, nil
	}
	return overrides, nil
}

func parseAppConnectionOverrides(plaintext []byte) (map[string]string, error) {
	var stored map[string]any
	if err := json.Unmarshal(plaintext, &stored); err != nil {
		return nil, err
	}
	overrides := make(map[string]string)
	for name, value := range stored {
		text, isText := value.(string)
		if overridableAppConnectionKeys[name] && isText {
			overrides[name] = text
		}
	}
	return overrides, nil
}

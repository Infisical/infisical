package github

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	provider  = models.ProviderGitHub
	AppMethod = "github-app"
	oauth     = "oauth"
	pat       = "pat"
)

var idPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func schema(fields ...credschema.Field) credschema.Object {
	fields = append(fields, credschema.Field{Name: "instanceType", Optional: true, Enum: []string{"cloud", "server"}}, credschema.Field{Name: "host", Trim: true, Optional: true})
	return credschema.Object{Fields: fields, Refine: func(fields map[string]any) []errutil.Issue {
		if fields["instanceType"] == "server" && (fields["host"] == nil || fields["host"] == "") {
			return []errutil.Issue{{Code: "too_small", Message: "Host is required for server instance type", Path: []any{"host"}}}
		}
		return nil
	}}
}

func init() {
	appFields := schema(
		credschema.Field{Name: "code", Trim: true, Min: 1, MinMsg: "GitHub App code required"},
		credschema.Field{Name: "installationId", Min: 1, MinMsg: "GitHub App Installation ID required"},
		credschema.Field{Name: "gitHubAppId", Optional: true, Nullable: true, Pattern: idPattern, PatternMsg: "Invalid uuid"},
	)
	oauthFields := schema(credschema.Field{Name: "code", Trim: true, Min: 1, MinMsg: "OAuth code required"})
	patFields := schema(credschema.Field{Name: "personalAccessToken", Trim: true, Min: 1, MinMsg: "Personal Access Token required"})
	registry.Register(registry.Definition{
		App: provider, SupportsGateways: true, Methods: []registry.Method{
			{Method: oauth, Name: "OAuth", Sanitized: []string{"instanceType", "host"}, Credentials: oauthFields},
			{Method: AppMethod, Name: "GitHub App", UsesGitHubApp: true, Sanitized: []string{"instanceType", "host", "gitHubAppId"}, Credentials: appFields},
			{Method: pat, Name: "Personal Access Token", Sanitized: []string{"instanceType", "host"}, Credentials: patFields},
		},
		UpdateCredentials: []credschema.Object{appFields, oauthFields, patFields},
		OptionExtras: func(env registry.Env) map[string]any {
			out := map[string]any{}
			if id := env["INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID"]; id != "" {
				out["oauthClientId"] = id
			}
			if slug := env["INF_APP_CONNECTION_GITHUB_APP_SLUG"]; slug != "" {
				out["appClientSlug"] = slug
			}
			return out
		},
		Validate: validate, Routes: registerLookups,
	})
}

func hostFor(credentials models.Credentials) string {
	host := credentials.String("host")
	if host == "" {
		return "github.com"
	}
	return host
}

func instanceFor(credentials models.Credentials) models.GitHubInstanceType {
	return models.GitHubInstanceType(credentials.String("instanceType"))
}

func appIdentity(credentials models.Credentials) *uuid.UUID {
	raw := credentials.String("gitHubAppId")
	if id, err := uuid.Parse(raw); err == nil {
		return &id
	}
	return nil
}

func headers(token string) http.Header {
	return http.Header{"Accept": {"application/vnd.github+json"}, "Authorization": {"Bearer " + token}, "X-Github-Api-Version": {"2022-11-28"}}
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	if in.GatewayID != nil {
		return nil, errutil.NotImplemented("GitHub connections through a gateway are not available in this build yet")
	}
	creds := in.Credentials
	host, instance := hostFor(creds), instanceFor(creds)
	out := models.Credentials{}
	for _, k := range []string{"instanceType", "host"} {
		if v, ok := creds[k]; ok {
			out[k] = v
		}
	}
	var app *registry.GitHubAppCredentials
	if in.Method == AppMethod {
		id := appIdentity(creds)
		var err error
		app, err = deps.ResolveGitHubApp(ctx, provider, id, in.OrgID, in.ProjectID)
		if err != nil {
			return nil, err
		}
		host = "github.com"
		delete(out, "host")
		if app.Host != nil {
			host = *app.Host
			out["host"] = host
		}
		if id != nil {
			instance = app.InstanceType
			if instance == "" {
				instance = models.GitHubCloud
			}
			out["instanceType"] = string(instance)
		}
		out["gitHubAppId"] = creds["gitHubAppId"]
	}
	api, err := registry.GitHubAPIBase(host, instance)
	if err != nil {
		return nil, err
	}
	if in.Method == pat {
		token := creds.String("personalAccessToken")
		if _, err := registry.REST(ctx, deps, http.MethodGet, api+"/user", headers(token), nil, nil); err != nil {
			if errors.Is(err, egress.ErrBlocked) {
				return nil, errutil.BadRequest("%s", egress.URLRefusedMessage)
			}
			return nil, errutil.BadRequest("Unable to validate Personal Access Token: verify token has proper permissions")
		}
		out["personalAccessToken"] = token
		return out, nil
	}
	if err := registry.AssertGitHubHostAllowed(host, deps.Cloud); err != nil {
		return nil, err
	}
	var clientID, clientSecret string
	if app != nil {
		clientID, clientSecret = app.ClientID, app.ClientSecret
	} else {
		env, err := deps.Env(ctx)
		if err != nil {
			return nil, err
		}
		trustedHost := env["INF_APP_CONNECTION_GITHUB_APP_HOST"]
		if !strings.EqualFold(host, "github.com") && !strings.EqualFold(host, trustedHost) {
			return nil, errutil.BadRequest("GitHub OAuth host must match the instance-configured GitHub host")
		}
		clientID, clientSecret = env["INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID"], env["INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_SECRET"]
	}
	code := creds.String("code")
	if in.Method == AppMethod && code == "" {
		return nil, errutil.BadRequest("GitHub App code required")
	}
	token, err := ExchangeCode(ctx, deps, provider, host, clientID, clientSecret, code)
	if err != nil {
		return nil, err
	}
	if in.Method == AppMethod {
		installation := creds.String("installationId")
		if err := CheckInstallation(ctx, deps, api, token, installation, true); err != nil {
			return nil, err
		}
		out["installationId"] = installation
	} else {
		out["accessToken"] = token
	}
	return out, nil
}

func ExchangeCode(ctx context.Context, deps *registry.Deps, app models.Provider, host, clientID, clientSecret, code string) (string, error) {
	if clientID == "" || clientSecret == "" {
		method := "OAuth"
		if app == models.ProviderGitHubRadar {
			method = " App"
		}
		return "", errutil.InternalServer("GitHub %s environment variables have not been configured", method)
	}
	if code == "" {
		return "", errutil.BadRequest("GitHub authorization code required")
	}
	fields := map[string]string{"client_id": clientID, "client_secret": clientSecret, "code": code, "redirect_uri": deps.SiteURL + "/organization/app-connections/" + string(app) + "/oauth/callback"}
	h := http.Header{"Accept": {"application/json"}, "Content-Type": {"application/json"}}
	endpoint := "https://" + host + "/login/oauth/access_token"
	var result struct {
		Token       string `json:"access_token"`
		Error       string
		Description string `json:"error_description"`
	}
	var err error
	if app == models.ProviderGitHubRadar {
		q := url.Values{}
		for k, v := range fields {
			q.Set(k, v)
		}
		_, err = registry.REST(ctx, deps, http.MethodGet, endpoint+"?"+q.Encode(), h, nil, &result)
	} else {
		data, marshalErr := json.Marshal(fields)
		if marshalErr != nil {
			return "", marshalErr
		}
		_, err = registry.REST(ctx, deps, http.MethodPost, endpoint, h, bytes.NewReader(data), &result)
	}
	if err != nil {
		return "", errutil.BadRequest("Unable to validate connection: verify credentials")
	}
	if result.Error != "" {
		return "", errutil.BadRequest("Unable to validate credentials: GitHub responded with an error: %s - %s", result.Error, result.Description)
	}
	return result.Token, nil
}

func CheckInstallation(ctx context.Context, deps *registry.Deps, base, token, installation string, paginate bool) error {
	if token == "" {
		return errutil.InternalServer("Missing access token")
	}
	id, parseErr := strconv.ParseInt(strings.TrimSpace(installation), 10, 64)
	for i := 1; i <= 100; i++ {
		var body struct{ Installations []struct{ ID int64 } }
		endpoint := base + "/user/installations"
		if paginate {
			endpoint += "?per_page=100&page=" + strconv.Itoa(i)
		}
		if _, err := registry.REST(ctx, deps, http.MethodGet, endpoint, headers(token), nil, &body); err != nil {
			return err
		}
		for _, candidate := range body.Installations {
			if parseErr == nil && candidate.ID == id {
				return nil
			}
		}
		if !paginate || len(body.Installations) < 100 {
			break
		}
	}
	return errutil.Forbidden("User does not have access to the provided installation")
}

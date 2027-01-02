package azureauth

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	OAuth           = "oauth"
	ClientSecret    = "client-secret"
	Certificate     = "certificate"
	ManagedIdentity = "managed-identity"
	AccessToken     = "access-token"
	Graph           = "https://graph.microsoft.com"
	Audience        = "api://AzureADTokenExchange"
)

var uuidPattern = regexp.MustCompile(`(?i)^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

func ID(key, label string) credschema.Field {
	f := credschema.Required(key, label+" required")
	f.Pattern, f.PatternMsg = uuidPattern, "Invalid uuid"
	return f
}

func SecretMethod(extras ...credschema.Field) registry.Method {
	id, secret := ID("clientId", "Client ID"), credschema.Required("clientSecret", "Client Secret required")
	id.Max, id.MaxMsg = 50, "Client ID must be at most 50 characters long"
	secret.Max, secret.MaxMsg = 50, "Client Secret must be at most 50 characters long"
	key := ID("clientSecretKeyId", "Client Secret Key ID")
	key.Optional = true
	return method(ClientSecret, "Client Secret", append([]credschema.Field{id, secret, ID("tenantId", "Tenant ID"), key}, extras...), "clientId", "tenantId")
}

func ManagedMethod(extras ...credschema.Field) registry.Method {
	return method(ManagedIdentity, "Managed Identity", append([]credschema.Field{ID("tenantId", "Tenant ID"), ID("clientId", "Client ID")}, extras...), "tenantId", "clientId")
}

func OAuthMethod(optionalTenant bool, extras ...credschema.Field) registry.Method {
	tenant := credschema.Required("tenantId", "Tenant ID required")
	if optionalTenant {
		tenant.Optional, tenant.Min = true, 0
	}
	return method(OAuth, "OAuth", append([]credschema.Field{credschema.Required("code", "OAuth code required"), tenant}, extras...), "tenantId")
}

func CertificateMethod() registry.Method {
	return method(Certificate, "Certificate", []credschema.Field{
		ID("tenantId", "Tenant ID"), ID("clientId", "Client ID"),
		credschema.Required("certificateBody", "Certificate body required"), credschema.Required("privateKey", "Private Key required"),
	}, "clientId", "tenantId")
}

func method(name, display string, fields []credschema.Field, sanitized ...string) registry.Method {
	m := registry.Method{Method: name, Name: display, Credentials: credschema.Object{Fields: fields}, Sanitized: sanitized}
	if name == ClientSecret {
		m.RotationStrategy = models.RotationStrategyAzureClientSecret
	}
	for i := range fields {
		field := &fields[i]
		if field.Name == "orgName" || field.Name == "subscriptionId" {
			m.Sanitized = append(m.Sanitized, field.Name)
		}
	}
	return m
}

type Client struct {
	Scope      string
	OAuthScope string
	EnvPrefix  string
}

func (c Client) Options(env registry.Env) map[string]any {
	if id := env[c.EnvPrefix+"_CLIENT_ID"]; id != "" {
		return map[string]any{"oauthClientId": id}
	}
	return nil
}

func (c Client) Definition(app models.Provider, methods ...registry.Method) registry.Definition {
	d := registry.Definition{App: app, Methods: methods, Validate: c.Validate, Federated: Federated,
		SupportsCredentialRotation: true, RotatingMethod: ClientSecret}
	if c.EnvPrefix != "" {
		d.OptionExtras = c.Options
	}
	return d
}

func Federated(deps *registry.Deps, conn *models.Revealed) map[string]any {
	if conn.Method != ManagedIdentity {
		return nil
	}
	var issuer any
	if deps.SiteURL != "" {
		issuer = strings.TrimRight(deps.SiteURL, "/") + "/api/v1/oidc-issuer/organizations/" + conn.OrgID.String()
	}
	return map[string]any{"issuerUrl": issuer, "subjectIdentifier": "app-connection:" + conn.ID.String(), "audience": Audience}
}

func (c Client) Validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	if in.Method == ManagedIdentity && in.ConnectionID == uuid.Nil {
		return in.Credentials, nil
	}
	return c.Exchange(ctx, deps, in, false)
}

func (c Client) Exchange(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput, refresh bool) (models.Credentials, error) {
	creds := in.Credentials
	tenant := creds.String("tenantId")
	if tenant == "" {
		tenant = "common"
	}
	endpoint := "https://login.microsoftonline.com/" + url.PathEscape(tenant) + "/oauth2/v2.0/token"
	form := url.Values{"grant_type": {"client_credentials"}, "scope": {c.Scope}, "client_id": {creds.String("clientId")}}
	switch in.Method {
	case OAuth:
		if c.OAuthScope != "" {
			form.Set("scope", c.OAuthScope)
		}
		if !refresh && deps.SiteURL == "" {
			return nil, errutil.InternalServer("SITE_URL env var is required to complete Azure OAuth flow")
		}
		env, err := deps.Env(ctx)
		if err != nil {
			return nil, err
		}
		id, secret := env[c.EnvPrefix+"_CLIENT_ID"], env[c.EnvPrefix+"_CLIENT_SECRET"]
		if id == "" || secret == "" {
			return nil, errutil.InternalServer("Azure OAuth environment variables have not been configured")
		}
		form.Set("client_id", id)
		form.Set("client_secret", secret)
		if refresh {
			form.Set("grant_type", "refresh_token")
			form.Set("refresh_token", creds.String("refreshToken"))
		} else {
			form.Set("grant_type", "authorization_code")
			form.Set("code", creds.String("code"))
			form.Set("redirect_uri", strings.TrimRight(deps.SiteURL, "/")+"/organization/app-connections/azure/oauth/callback")
		}
	case ClientSecret:
		form.Set("client_secret", creds.String("clientSecret"))
	case Certificate, ManagedIdentity:
		var assertion string
		var err error
		switch {
		case in.Method == Certificate:
			assertion, err = certificateAssertion(creds, endpoint)
		case deps.SignOIDCToken == nil:
			return nil, errutil.NotImplemented("Azure managed identity requires the OIDC issuer").WithShownMessage()
		default:
			assertion, err = deps.SignOIDCToken(ctx, in.ConnectionID, in.OrgID, in.ProjectID, Audience)
		}
		if err != nil {
			return nil, err
		}
		form.Set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer")
		form.Set("client_assertion", assertion)
	default:
		return nil, errutil.BadRequest("Unsupported connection method")
	}
	var token struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
	}
	start := time.Now()
	err := request(ctx, deps, http.MethodPost, endpoint, http.Header{"Content-Type": {"application/x-www-form-urlencoded"}}, strings.NewReader(form.Encode()), &token)
	if err != nil {
		if in.Method == OAuth {
			return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
		}
		var upstream *responseError
		if errors.As(err, &upstream) && upstream.Description != "" {
			return nil, errutil.BadRequest("Failed to get access token: %s", upstream.Description)
		}
		return nil, errutil.BadRequest("Failed to get access token: Unknown error")
	}
	if token.AccessToken == "" {
		return nil, errutil.BadRequest("Failed to get access token: Unknown error")
	}
	out := maps.Clone(creds)
	delete(out, "code")
	out["accessToken"], out["expiresAt"] = token.AccessToken, start.UnixMilli()+token.ExpiresIn*1000
	if token.RefreshToken != "" {
		out["refreshToken"] = token.RefreshToken
	}
	return out, nil
}

func TokenErrorDetail(err error) string {
	return strings.TrimPrefix(ErrorDetail(err), "Failed to get access token: ")
}

func (c Client) Token(ctx context.Context, deps *registry.RouteDeps, conn *models.Revealed) (string, error) {
	token := conn.Credentials.String("accessToken")
	var expiry int64
	switch v := conn.Credentials["expiresAt"].(type) {
	case float64:
		expiry = int64(v)
	case int64:
		expiry = v
	case json.Number:
		if parsed, err := v.Int64(); err == nil {
			expiry = parsed
		}
	}
	if conn.Method == AccessToken || (token != "" && expiry > time.Now().Add(5*time.Minute).UnixMilli()) {
		return token, nil
	}
	updated, err := c.Exchange(ctx, deps.Deps, &registry.ValidateInput{Method: conn.Method, Credentials: conn.Credentials,
		ConnectionID: conn.ID, OrgID: conn.OrgID, ProjectID: conn.ProjectID}, true)
	if err != nil {
		return "", err
	}
	if err := deps.SaveRefreshedCredentials(ctx, conn.ID, updated, conn.CredentialsHash); err != nil {
		return "", err
	}
	return updated.String("accessToken"), nil
}

package gcp

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	provider      = models.ProviderGCP
	impersonation = "service-account-impersonation"
	federation    = "workload-identity-federation"
	cloudScope    = "https://www.googleapis.com/auth/cloud-platform"
	sourceEnv     = "INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL"
)

var (
	emailPattern    = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)
	providerPattern = regexp.MustCompile(`^projects/[0-9]{1,20}/locations/global/workloadIdentityPools/[a-z0-9-]{4,32}/providers/[a-z0-9-]{4,32}$`)
)

func init() {
	email := credschema.Field{Name: "serviceAccountEmail", Trim: true, Min: 1, MinMsg: "Service account email required", Pattern: emailPattern, PatternMsg: "Invalid email"}
	imp := credschema.Object{Fields: []credschema.Field{email, {Name: "workloadIdentityProvider", Kind: credschema.Any, Optional: true}}, Refine: func(c map[string]any) []errutil.Issue {
		if _, ok := c["workloadIdentityProvider"]; ok {
			return []errutil.Issue{{Code: "invalid_type", Message: "A Service Account Impersonation connection has no workload identity provider. Create a Workload Identity Federation connection instead.", Path: []any{"workloadIdentityProvider"}}}
		}
		return nil
	}}
	email.Optional, email.Max = true, 254
	fed := credschema.Object{Fields: []credschema.Field{
		{Name: "workloadIdentityProvider", Trim: true, Min: 1, MinMsg: "Workload identity provider required", Max: 255, Pattern: providerPattern, PatternMsg: "Workload identity provider must be in the format projects/<project-number>/locations/global/workloadIdentityPools/<pool-id>/providers/<provider-id>"}, email,
	}}
	registry.Register(registry.Definition{
		App: provider, Methods: []registry.Method{
			{Method: impersonation, Name: "Service Account Impersonation", Credentials: imp},
			{Method: federation, Name: "Workload Identity Federation", Credentials: fed, Sanitized: []string{"workloadIdentityProvider", "serviceAccountEmail"}},
		},
		UpdateCredentials: []credschema.Object{fed, imp}, Validate: validate, Routes: registerLookups,
		Federated: func(deps *registry.Deps, c *models.Revealed) map[string]any {
			if c.Method != federation {
				return nil
			}
			wp := c.Credentials.String("workloadIdentityProvider")
			var issuer any
			if deps.SiteURL != "" {
				issuer = deps.SiteURL + "/api/v1/oidc-issuer/organizations/" + c.OrgID.String()
			}
			return map[string]any{"issuerUrl": issuer, "subjectIdentifier": "app-connection:" + c.ID.String(), "audience": audience(wp)}
		},
	})
}

func audience(wp string) string { return "https://iam.googleapis.com/" + wp }

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	email := in.Credentials.String("serviceAccountEmail")
	if in.Method == impersonation {
		org := in.OrgID.String()
		suffix := org[:13]
		if !strings.HasSuffix(strings.SplitN(email, "@", 2)[0], suffix) {
			return nil, errutil.BadRequest("GCP service account ID must have a suffix of %q e.g. service-account-%s@my-project.iam.gserviceaccount.com", suffix, suffix)
		}
		if _, err := impersonationToken(ctx, deps, email); err != nil {
			return nil, err
		}
		return in.Credentials, nil
	}
	if !strings.HasPrefix(deps.SiteURL, "https://") {
		return nil, errutil.BadRequest("Workload Identity Federation requires SITE_URL to be this instance's public https URL, because GCP fetches the signing keys from it. Set SITE_URL and try again.")
	}
	if deps.SignOIDCToken == nil {
		return nil, oidcIssuerRequired()
	}
	if in.ConnectionID == uuid.Nil {
		return in.Credentials, nil
	}
	return federatedToken(ctx, deps, in.ConnectionID, in.OrgID, in.ProjectID, in.Credentials)
}

func impersonationToken(ctx context.Context, deps *registry.Deps, email string) (string, error) {
	env, err := deps.Env(ctx)
	if err != nil {
		return "", err
	}
	raw := env[sourceEnv]
	if raw == "" {
		return "", errutil.InternalServer("Environment variables have not been configured for GCP Service Account Impersonation")
	}
	ctx = context.WithValue(ctx, oauth2.HTTPClient, deps.HTTPClient)
	var config struct{ Type string }
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return "", errutil.InternalServer("Failed to initialize GCP source credentials")
	}
	sourceType := google.ServiceAccount
	if config.Type == string(google.ExternalAccount) {
		sourceType = google.ExternalAccount
	}
	source, err := google.CredentialsFromJSONWithType(ctx, []byte(raw), sourceType, cloudScope)
	if err != nil {
		return "", errutil.InternalServer("Failed to initialize GCP source credentials")
	}
	tok, err := source.TokenSource.Token()
	if err != nil {
		return "", errutil.BadRequest("Unable to validate connection")
	}
	result, err := generateAccessToken(ctx, deps, email, tok.AccessToken)
	if err != nil {
		return "", registry.RESTError(err, "Unable to validate connection", "Unable to validate connection")
	}
	return result.AccessToken, nil
}

type generatedToken struct {
	AccessToken string
	ExpireTime  time.Time
}

func postJSON(ctx context.Context, deps *registry.Deps, endpoint, token string, payload map[string]any, result any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	h := http.Header{"Content-Type": {"application/json"}, "Accept": {"application/json"}}
	if token != "" {
		h.Set("Authorization", "Bearer "+token)
	}
	_, err = registry.REST(ctx, deps, http.MethodPost, endpoint, h, bytes.NewReader(body), result)
	return err
}

func generateAccessToken(ctx context.Context, deps *registry.Deps, email, token string) (generatedToken, error) {
	var result generatedToken
	err := postJSON(ctx, deps, "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/"+url.PathEscape(email)+":generateAccessToken", token,
		map[string]any{"scope": []string{cloudScope}, "lifetime": "3600s", "delegates": []string{}}, &result)
	if err == nil && result.AccessToken == "" {
		err = errutil.BadRequest("Unable to validate connection")
	}
	return result, err
}

func federatedToken(ctx context.Context, deps *registry.Deps, id, orgID uuid.UUID, projectID string, credentials models.Credentials) (models.Credentials, error) {
	if deps.SignOIDCToken == nil {
		return nil, oidcIssuerRequired()
	}
	wp := credentials.String("workloadIdentityProvider")
	email := credentials.String("serviceAccountEmail")
	subject, err := deps.SignOIDCToken(ctx, id, orgID, projectID, audience(wp))
	if err != nil {
		return nil, err
	}
	var token struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	err = postJSON(ctx, deps, "https://sts.googleapis.com/v1/token", "", map[string]any{
		"grantType": "urn:ietf:params:oauth:grant-type:token-exchange", "audience": "//iam.googleapis.com/" + wp, "scope": cloudScope,
		"requestedTokenType": "urn:ietf:params:oauth:token-type:access_token", "subjectTokenType": "urn:ietf:params:oauth:token-type:jwt", "subjectToken": subject,
	}, &token)
	if err != nil {
		return nil, registry.RESTError(err, "GCP's Security Token Service token exchange failed", "Unable to validate connection")
	}
	if token.AccessToken == "" {
		return nil, errutil.BadRequest("Unable to validate connection")
	}
	access, expiry := token.AccessToken, time.Now().UnixMilli()+token.ExpiresIn*1000
	if email != "" {
		generated, err := generateAccessToken(ctx, deps, email, access)
		if err != nil {
			return nil, registry.RESTError(err, "GCP could not issue an access token for service account '"+email+"'", "Unable to validate connection")
		}
		access, expiry = generated.AccessToken, generated.ExpireTime.UnixMilli()
	}
	out := models.Credentials{"workloadIdentityProvider": wp, "accessToken": access, "expiresAt": expiry}
	if email != "" {
		out["serviceAccountEmail"] = email
	}
	return out, nil
}

func oidcIssuerRequired() *errutil.Error {
	return errutil.NotImplemented("GCP workload identity federation requires the OIDC issuer").WithShownMessage()
}

func accessToken(ctx context.Context, deps *registry.RouteDeps, c *models.Revealed) (string, error) {
	if c.Method == impersonation {
		email := c.Credentials.String("serviceAccountEmail")
		return impersonationToken(ctx, deps.Deps, email)
	}
	token := c.Credentials.String("accessToken")
	if expiry, ok := c.Credentials["expiresAt"].(float64); ok && token != "" && expiry > float64(time.Now().Add(5*time.Minute).UnixMilli()) {
		return token, nil
	}
	updated, err := federatedToken(ctx, deps.Deps, c.ID, c.OrgID, c.ProjectID, c.Credentials)
	if err != nil {
		return "", err
	}
	if err := deps.SaveRefreshedCredentials(ctx, c.ID, updated, c.CredentialsHash); err != nil {
		return "", err
	}
	return updated.String("accessToken"), nil
}

// AccessToken returns a Google Cloud access token for the connection, refreshing and saving a federated one
// when it expires.
func AccessToken(ctx context.Context, deps *registry.RouteDeps, c *models.Revealed) (string, error) {
	return accessToken(ctx, deps, c)
}

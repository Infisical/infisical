package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/mail"
	"net/url"
	"strings"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"

	"github.com/infisical/api/internal/platform/errutil"
)

const gcpCloudScope = "https://www.googleapis.com/auth/cloud-platform"

var gcpDefaultScopes = []any{"https://www.googleapis.com/auth/iam", gcpCloudScope}

// GcpIam leases short-lived access tokens for a service account the instance's GCP credential can impersonate.
// Tokens expire on their own, so revocation does nothing.
type GcpIam struct {
	HTTP *http.Client
	// SourceCredential returns INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL, empty when unset.
	SourceCredential func(ctx context.Context) (string, error)
	// ProjectOrgID returns the org of a project, empty when the project does not exist.
	ProjectOrgID func(ctx context.Context, projectID string) (string, error)
}

type gcpIamInputs struct {
	serviceAccountEmail string
	tokenScopes         []string
}

func parseGcpIamInputs(in Inputs) (*gcpIamInputs, error) {
	email := strings.TrimSpace(str(in, "serviceAccountEmail"))
	if email == "" {
		return nil, errutil.Invalid("Service account email required", "serviceAccountEmail")
	}
	if address, err := mail.ParseAddress(email); err != nil || address.Address != email {
		return nil, errutil.Invalid("Invalid email", "serviceAccountEmail")
	}
	if len(email) > 128 {
		return nil, errutil.Invalid("String must contain at most 128 character(s)", "serviceAccountEmail")
	}
	p := &gcpIamInputs{serviceAccountEmail: email}
	if _, set := in["tokenScopes"]; !set {
		p.tokenScopes = strList(Inputs{"s": gcpDefaultScopes}, "s")
		return p, nil
	}
	p.tokenScopes = strList(in, "tokenScopes")
	if len(p.tokenScopes) == 0 {
		return nil, errutil.Invalid("At least one scope is required", "tokenScopes")
	}
	return p, nil
}

func (g GcpIam) ValidateInputs(ctx context.Context, in Inputs, meta ValidateMeta) (Inputs, error) {
	p, err := parseGcpIamInputs(in)
	if err != nil {
		return nil, err
	}
	orgID, err := g.ProjectOrgID(ctx, meta.ProjectID)
	if err != nil {
		return nil, err
	}
	if orgID == "" {
		return nil, errutil.NotFound("Project with ID '%s' not found", meta.ProjectID)
	}
	expectedSuffix := strings.Join(strings.SplitN(orgID, "-", 3)[:2], "-")
	if accountID := strings.Split(p.serviceAccountEmail, "@")[0]; !strings.HasSuffix(accountID, expectedSuffix) {
		return nil, errutil.BadRequest("GCP service account ID must have a suffix of %q", expectedSuffix).WithName("GcpIamServiceAccountSuffixError")
	}
	scopes := make([]any, len(p.tokenScopes))
	for i, s := range p.tokenScopes {
		scopes[i] = s
	}
	return Inputs{"serviceAccountEmail": p.serviceAccountEmail, "tokenScopes": scopes}, nil
}

func (g GcpIam) token(ctx context.Context, p *gcpIamInputs, lifetime time.Duration) (string, error) {
	raw, err := g.SourceCredential(ctx)
	if err != nil {
		return "", err
	}
	if raw == "" {
		return "", errutil.InternalServer("Environment variable has not been configured: INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL")
	}
	ctx = context.WithValue(ctx, oauth2.HTTPClient, g.HTTP)
	var config struct{ Type string }
	_ = json.Unmarshal([]byte(raw), &config)
	sourceType := google.ServiceAccount
	if config.Type == string(google.ExternalAccount) {
		sourceType = google.ExternalAccount
	}
	source, err := google.CredentialsFromJSONWithType(ctx, []byte(raw), sourceType, gcpCloudScope)
	if err != nil {
		return "", errutil.BadRequest("Unable to validate connection")
	}
	sourceToken, err := source.TokenSource.Token()
	if err != nil {
		return "", errutil.BadRequest("Unable to validate connection")
	}

	seen := map[string]bool{}
	scopes := []string{}
	for _, s := range p.tokenScopes {
		if !seen[s] {
			seen[s] = true
			scopes = append(scopes, s)
		}
	}
	body, _ := json.Marshal(map[string]any{"scope": scopes, "lifetime": fmt.Sprintf("%ds", int(lifetime.Seconds())), "delegates": []string{}})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/"+url.PathEscape(p.serviceAccountEmail)+":generateAccessToken", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+sourceToken.AccessToken)
	res, err := g.HTTP.Do(req)
	if err != nil {
		return "", errutil.BadRequest("%s", err.Error())
	}
	defer res.Body.Close() //nolint:errcheck // read-only
	var result struct {
		AccessToken string `json:"accessToken"`
		Error       struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	raw2, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	_ = json.Unmarshal(raw2, &result)
	if res.StatusCode >= 300 {
		if result.Error.Message != "" {
			return "", errutil.BadRequest("%s", result.Error.Message)
		}
		return "", errutil.BadRequest("Request failed with status code %d", res.StatusCode)
	}
	if result.AccessToken == "" {
		return "", errutil.BadRequest("Unable to validate connection")
	}
	return result.AccessToken, nil
}

func (g GcpIam) ValidateConnection(ctx context.Context, in Inputs, projectID string) error {
	p, err := parseGcpIamInputs(in)
	if err != nil {
		return err
	}
	if _, err := g.ValidateInputs(ctx, in, ValidateMeta{ProjectID: projectID}); err != nil {
		return err
	}
	if _, err := g.token(ctx, p, 10*time.Second); err != nil {
		return connectFailed(errorMessage(err), p.serviceAccountEmail)
	}
	return nil
}

func (g GcpIam) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseGcpIamInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	ttl := time.Until(req.ExpireAt).Truncate(time.Second)
	if ttl < 0 {
		ttl = 0
	}
	token, err := g.token(ctx, p, ttl)
	if err != nil {
		return nil, createFailed(errorMessage(err), p.serviceAccountEmail)
	}
	return &Issued{
		EntityID: randomString(alphaNumeric, 32),
		Data:     map[string]any{"SERVICE_ACCOUNT_EMAIL": p.serviceAccountEmail, "TOKEN": token},
	}, nil
}

func (GcpIam) Revoke(_ context.Context, req RevokeRequest) (string, error) {
	return req.EntityID, nil
}

// Renew issues a fresh token (which the caller does not see) to prove the account can still be impersonated.
func (g GcpIam) Renew(ctx context.Context, in Inputs, entityID string, expireAt time.Time, projectID string) (string, error) {
	if _, err := g.Create(ctx, CreateRequest{Inputs: in, ExpireAt: expireAt, ProjectID: projectID}); err != nil {
		p, parseErr := parseGcpIamInputs(in)
		if parseErr != nil {
			return "", parseErr
		}
		return "", renewFailed(errorMessage(err), p.serviceAccountEmail)
	}
	return entityID, nil
}

func (GcpIam) PersistedLeaseFields() []string { return nil }

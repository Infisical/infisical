package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	entraLoginURL = "https://login.microsoftonline.com"
	entraGraphURL = "https://graph.microsoft.com/v1.0/"
)

// AzureEntraID leases an existing Entra ID user by resetting its password; revoking resets it again so the
// leased password stops working.
type AzureEntraID struct {
	HTTP *http.Client
	// LoginURL and GraphURL default to Microsoft's public endpoints.
	LoginURL, GraphURL string
}

// EntraUser is a directory user offered when configuring the dynamic secret.
type EntraUser struct {
	Name  string
	ID    string
	Email string
}

type entraInputs struct {
	tenantID, userID, email, applicationID, clientSecret string
}

func parseEntraInputs(in Inputs) (*entraInputs, error) {
	p := &entraInputs{
		tenantID: strings.TrimSpace(str(in, "tenantId")), userID: strings.TrimSpace(str(in, "userId")),
		email: strings.TrimSpace(str(in, "email")), applicationID: strings.TrimSpace(str(in, "applicationId")),
		clientSecret: strings.TrimSpace(str(in, "clientSecret")),
	}
	for key, value := range map[string]string{"tenantId": p.tenantID, "userId": p.userID, "email": p.email, "applicationId": p.applicationID, "clientSecret": p.clientSecret} {
		if value == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", key)
		}
	}
	return p, nil
}

func (AzureEntraID) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseEntraInputs(in)
	if err != nil {
		return nil, err
	}
	return Inputs{"tenantId": p.tenantID, "userId": p.userID, "email": p.email, "applicationId": p.applicationID, "clientSecret": p.clientSecret}, nil
}

func (a AzureEntraID) loginURL() string {
	if a.LoginURL != "" {
		return a.LoginURL
	}
	return entraLoginURL
}

func (a AzureEntraID) graphURL() string {
	if a.GraphURL != "" {
		return a.GraphURL
	}
	return entraGraphURL
}

// send mirrors axios: a non-2xx status is an error "Request failed with status code N".
func (a AzureEntraID) send(req *http.Request, out any) (int, error) {
	res, err := a.HTTP.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close() //nolint:errcheck // read-only
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if res.StatusCode >= 300 {
		return res.StatusCode, errutil.BadRequest("Request failed with status code %d", res.StatusCode)
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return res.StatusCode, err
		}
	}
	return res.StatusCode, nil
}

func (a AzureEntraID) token(ctx context.Context, tenantID, applicationID, clientSecret string) (string, error) {
	form := url.Values{
		"grant_type": {"client_credentials"}, "client_id": {applicationID},
		"client_secret": {clientSecret}, "scope": {"https://graph.microsoft.com/.default"},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.loginURL()+"/"+url.PathEscape(tenantID)+"/oauth2/v2.0/token", strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var body struct {
		AccessToken string `json:"access_token"`
	}
	status, err := a.send(req, &body)
	if err != nil {
		return "", err
	}
	if status != http.StatusOK {
		return "", errutil.BadRequest("Failed to authorize to Microsoft Entra ID")
	}
	return body.AccessToken, nil
}

func (a AzureEntraID) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	p, err := parseEntraInputs(in)
	if err != nil {
		return err
	}
	if _, err := a.token(ctx, p.tenantID, p.applicationID, p.clientSecret); err != nil {
		return connectFailed(errorMessage(err), p.clientSecret, p.applicationID, p.tenantID)
	}
	return nil
}

func (a AzureEntraID) resetPassword(ctx context.Context, p *entraInputs) (string, error) {
	password := randomString(redisPasswordCharset, 64)
	err := func() error {
		token, err := a.token(ctx, p.tenantID, p.applicationID, p.clientSecret)
		if err != nil {
			return err
		}
		body, _ := json.Marshal(map[string]any{"passwordProfile": map[string]any{"forceChangePasswordNextSignIn": false, "password": password}})
		req, err := http.NewRequestWithContext(ctx, http.MethodPatch, a.graphURL()+"/users/"+url.PathEscape(p.userID), bytes.NewReader(body))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		status, err := a.send(req, nil)
		if err != nil {
			return err
		}
		if status != http.StatusNoContent {
			return errutil.BadRequest("Failed to update password")
		}
		return nil
	}()
	if err != nil {
		return "", createFailed(errorMessage(err), p.clientSecret, p.applicationID, p.userID, p.email, password)
	}
	return password, nil
}

func (a AzureEntraID) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseEntraInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	password, err := a.resetPassword(ctx, p)
	if err != nil {
		return nil, err
	}
	return &Issued{EntityID: p.userID, Data: map[string]any{"email": p.email, "password": password}}, nil
}

func (a AzureEntraID) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseEntraInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	if _, err := a.resetPassword(ctx, p); err != nil {
		return "", revokeFailed(errorMessage(err), p.clientSecret, p.applicationID, req.EntityID)
	}
	return req.EntityID, nil
}

func (AzureEntraID) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (AzureEntraID) PersistedLeaseFields() []string { return nil }

// Users lists the tenant's users with the app registration's credentials.
func (a AzureEntraID) Users(ctx context.Context, tenantID, applicationID, clientSecret string) ([]EntraUser, error) {
	token, err := a.token(ctx, tenantID, applicationID, clientSecret)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.graphURL()+"/users", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Authorization", "Bearer "+token)
	var body struct {
		Value []struct {
			ID                string `json:"id"`
			DisplayName       string `json:"displayName"`
			UserPrincipalName string `json:"userPrincipalName"`
		} `json:"value"`
	}
	status, err := a.send(req, &body)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, errutil.BadRequest("Failed to fetch users")
	}
	users := make([]EntraUser, len(body.Value))
	for i, u := range body.Value {
		users[i] = EntraUser{Name: u.DisplayName, ID: u.ID, Email: u.UserPrincipalName}
	}
	return users, nil
}

package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

func (l *Lookups) validateHTTPCredentials(ctx context.Context, app models.App, method string, fields map[string]json.RawMessage) ([]byte, error) {
	switch app {
	case models.AppHCVault:
		return l.validateVaultCredentials(ctx, method, fields)
	case models.AppHeroku:
		return l.validateHerokuCredentials(ctx, method, fields)
	case models.AppRailway:
		var query string
		switch method {
		case railwayMethodAccountToken:
			query = "{ me { id } }"
		case railwayMethodProjectToken:
			query = "{ projectToken { projectId environmentId project { id } } }"
		case railwayMethodTeamToken:
			query = "{ projects { edges { node { id name team { id } } } } }"
		default:
			return nil, invalidMethod("account-token", "project-token", "team-token")
		}
		token, err := limitedCredential(fields, "apiToken", "API Token", 255)
		if err != nil {
			return nil, err
		}
		var data json.RawMessage
		if err := l.railwayQuery(ctx, method, token, query, nil, &data); err != nil {
			return nil, credentialRequestError(err)
		}
		return json.Marshal(railwayCredentials{APIToken: token})
	case models.AppSupabase:
		if method != "access-token" {
			return nil, invalidMethod("access-token")
		}
		key, err := limitedCredential(fields, "accessKey", "Access Key", 255)
		if err != nil {
			return nil, err
		}
		instance, err := credentialURL(fields, "Invalid url", false)
		if err != nil {
			return nil, err
		}
		target := supabaseCloudURL
		if instance != "" {
			target = trimTrailingSlash(instance)
		}
		headers := bearer(key)
		headers["Content-Type"] = "application/json"
		for attempt := 0; ; attempt++ {
			err := l.doJSON(ctx, httpCall{URL: target + "/v1/projects", Headers: headers}, nil)
			if err == nil {
				break
			}
			if responseStatus(err) != http.StatusTooManyRequests {
				return nil, credentialRequestError(err)
			}
			if attempt == supabaseRateLimitRetries {
				return nil, credentialRequestError(err)
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(supabaseRateLimitWait):
			}
		}
		out := map[string]string{"accessKey": key}
		if instance != "" {
			out["instanceUrl"] = instance
		}
		return json.Marshal(out)
	default:
		return l.validateOnePasswordCredentials(ctx, method, fields)
	}
}

func (l *Lookups) validateOnePasswordCredentials(ctx context.Context, method string, fields map[string]json.RawMessage) ([]byte, error) {
	if method != "api-token" {
		return nil, invalidMethod("api-token")
	}
	token, err := requiredCredential(fields, "apiToken", "API Token")
	if err != nil {
		return nil, err
	}
	instance, err := credentialURL(fields, "Invalid Connect Server instance URL", true)
	if err != nil {
		return nil, err
	}
	headers := bearer(token)
	headers["Accept"] = "application/json"
	var body []byte
	if err := l.doJSON(ctx, httpCall{URL: trimTrailingSlash(instance) + "/v1/vaults", Headers: headers}, &body); err != nil {
		return nil, credentialRequestError(err)
	}
	var vaults []json.RawMessage
	if err := json.Unmarshal(body, &vaults); err != nil || vaults == nil {
		return nil, errutil.BadRequest("Failed to validate credentials: Invalid response from 1Password API")
	}
	return json.Marshal(onePasswordCredentials{InstanceURL: instance, APIToken: token})
}

func (l *Lookups) validateVaultCredentials(ctx context.Context, method string, fields map[string]json.RawMessage) ([]byte, error) {
	if method != "access-token" && method != hcVaultMethodAppRole {
		return nil, invalidMethod("access-token", hcVaultMethodAppRole)
	}
	instance, err := credentialURL(fields, "Invalid Instance URL", true)
	if err != nil {
		return nil, err
	}
	out := map[string]string{"instanceUrl": instance}
	credentials := hcVaultCredentials{InstanceURL: instance}
	if raw, ok := fields["namespace"]; ok {
		if err := json.Unmarshal(raw, &credentials.Namespace); err != nil || bytes.Equal(raw, []byte("null")) {
			return nil, errutil.Invalid("Expected string", "credentials", "namespace")
		}
		credentials.Namespace = strings.TrimSpace(credentials.Namespace)
		out["namespace"] = credentials.Namespace
	}
	if method == hcVaultMethodAppRole {
		if credentials.RoleID, err = requiredCredential(fields, "roleId", "Role ID"); err != nil {
			return nil, err
		}
		if credentials.SecretID, err = requiredCredential(fields, "secretId", "Secret ID"); err != nil {
			return nil, err
		}
		out["roleId"], out["secretId"] = credentials.RoleID, credentials.SecretID
	} else {
		if credentials.AccessToken, err = requiredCredential(fields, "accessToken", "Access Token"); err != nil {
			return nil, err
		}
		out["accessToken"] = credentials.AccessToken
	}
	target := trimTrailingSlash(instance)
	token, err := l.hcVaultToken(ctx, method, target, credentials)
	if err != nil {
		if message := egressMessage(err); message != "" {
			return nil, errutil.BadRequest("%s", message)
		}
		return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
	}
	if err := l.doJSON(ctx, httpCall{URL: target + "/v1/auth/token/lookup-self", Headers: map[string]string{"X-Vault-Token": token}}, nil); err != nil {
		return nil, credentialRequestError(err)
	}
	return json.Marshal(out)
}

func (l *Lookups) validateHerokuCredentials(ctx context.Context, method string, fields map[string]json.RawMessage) ([]byte, error) {
	var credentials herokuCredentials
	switch method {
	case "auth-token":
		token, err := requiredCredential(fields, "authToken", "Auth Token")
		if err != nil {
			return nil, err
		}
		if !strings.HasPrefix(token, "HRKU-") {
			return nil, errutil.Invalid("Token must start with 'HRKU-'", "credentials", "authToken")
		}
		credentials.AuthToken = token
	case herokuOAuth:
		code, err := requiredCredential(fields, "code", "OAuth code")
		if err != nil {
			return nil, err
		}
		var grant struct {
			AccessToken  string `json:"access_token"`
			RefreshToken string `json:"refresh_token"`
			ExpiresIn    int64  `json:"expires_in"`
		}
		form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_secret": {l.deps.Settings.HerokuOAuthClientSecret}}
		if err := l.doJSON(ctx, httpCall{Method: http.MethodPost, URL: herokuTokenURL, Form: form}, &grant); err != nil {
			message := requestMessage(err)
			var status *statusError
			var response struct{ Message string }
			if errors.As(err, &status) && json.Unmarshal(status.Body, &response) == nil && response.Message != "" {
				message = response.Message
			}
			return nil, errutil.BadRequest("Failed to exchange OAuth code: %s", message)
		}
		if grant.AccessToken == "" {
			return nil, errutil.BadRequest("Unable to exchange OAuth code")
		}
		expires := time.Now().Add(time.Duration(grant.ExpiresIn)*time.Second - time.Minute)
		credentials = herokuCredentials{AuthToken: grant.AccessToken, RefreshToken: grant.RefreshToken, ExpiresAt: &expires}
	default:
		return nil, invalidMethod("auth-token", herokuOAuth)
	}
	headers := bearer(credentials.AuthToken)
	headers["Accept"] = "application/vnd.heroku+json; version=3"
	var response []byte
	if err := l.doJSON(ctx, httpCall{URL: herokuAPIURL + "/apps", Headers: headers}, &response); err != nil {
		return nil, credentialRequestError(err)
	}
	if emptyProviderResponse(response) {
		return nil, errutil.InternalServer("Failed to get apps: Response was empty").WithName("ExternalSystemError")
	}
	return json.Marshal(credentials)
}

func invalidMethod(methods ...string) error {
	return errutil.Invalid("Invalid discriminator value. Expected '"+strings.Join(methods, "' | '")+"'", "method")
}

func limitedCredential(fields map[string]json.RawMessage, field, label string, maxLen int) (string, error) {
	value, err := requiredCredential(fields, field, label)
	if err != nil {
		return "", err
	}
	if utf8.RuneCountInString(value) > maxLen {
		return "", errutil.Invalid("String must contain at most 255 character(s)", "credentials", field)
	}
	return value, nil
}

func credentialURL(fields map[string]json.RawMessage, invalid string, required bool) (string, error) {
	if !required && fields["instanceUrl"] == nil {
		return "", nil
	}
	value, err := requiredCredential(fields, "instanceUrl", "Instance URL")
	if err != nil {
		return "", err
	}
	target, err := url.Parse(value)
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") || target.Hostname() == "" {
		return "", errutil.Invalid(invalid, "credentials", "instanceUrl")
	}
	return value, nil
}

func egressMessage(err error) string {
	if errors.Is(err, egress.ErrBlocked) {
		return "Local IPs not allowed as URL"
	}
	return ""
}

func credentialRequestError(err error) error {
	if message := egressMessage(err); message != "" {
		return errutil.BadRequest("%s", message)
	}
	return errutil.BadRequest("Failed to validate credentials: %s", requestMessage(err))
}

func emptyProviderResponse(body []byte) bool {
	switch strings.TrimSpace(string(body)) {
	case "", "null", "false", "0", "\"\"":
		return true
	default:
		return false
	}
}

func providerResponseMessage(err error) string {
	var status *statusError
	if errors.As(err, &status) && !emptyProviderResponse(status.Body) {
		var body bytes.Buffer
		if json.Compact(&body, status.Body) == nil {
			return body.String()
		}
		raw, _ := json.Marshal(string(status.Body))
		return string(raw)
	}
	return requestMessage(err)
}

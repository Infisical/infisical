package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/platform/errutil"
)

const githubAPIURL = "https://api.github.com"

var pemPrivateKey = regexp.MustCompile(`^-----BEGIN(?:(?: RSA| PGP| ENCRYPTED)? PRIVATE KEY)-----\s*[\s\S]*?-----END(?:(?: RSA| PGP| ENCRYPTED)? PRIVATE KEY)-----$`)

// Github issues GitHub App installation access tokens, which expire on their own after an hour.
type Github struct {
	HTTP   *http.Client
	APIURL string
}

func (Github) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	appID, ok := num(in, "appId")
	if !ok {
		return nil, errutil.Invalid("Required", "appId")
	}
	if appID < 1 {
		return nil, errutil.Invalid("Number must be greater than or equal to 1", "appId")
	}
	installationID, ok := num(in, "installationId")
	if !ok {
		return nil, errutil.Invalid("Required", "installationId")
	}
	if installationID < 1 {
		return nil, errutil.Invalid("Number must be greater than or equal to 1", "installationId")
	}
	key := strings.TrimSpace(str(in, "privateKey"))
	if key == "" {
		return nil, errutil.Invalid("String must contain at least 1 character(s)", "privateKey")
	}
	if !pemPrivateKey.MatchString(key) {
		return nil, errutil.Invalid("Invalid PEM format for private key", "privateKey")
	}
	return Inputs{"appId": appID, "installationId": installationID, "privateKey": key}, nil
}

type githubToken struct {
	Token               string         `json:"token"`
	ExpiresAt           string         `json:"expires_at"`
	Permissions         map[string]any `json:"permissions"`
	RepositorySelection string         `json:"repository_selection"`
}

func (g Github) installationToken(ctx context.Context, in Inputs) (*githubToken, error) {
	appID, _ := num(in, "appId")
	installationID, _ := num(in, "installationId")
	appJWT, err := signAppJWT(strconv.FormatInt(int64(appID), 10), str(in, "privateKey"))
	if err != nil {
		return nil, errutil.InternalServer("Failed to sign JWT. JsonWebTokenError: %s", err.Error())
	}
	base := g.APIURL
	if base == "" {
		base = githubAPIURL
	}
	endpoint := fmt.Sprintf("%s/app/installations/%d/access_tokens", base, int64(installationID))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(nil))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github.v3+json")
	req.Header.Set("Authorization", "Bearer "+appJWT)
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	res, err := g.HTTP.Do(req)
	if err != nil {
		return nil, errutil.InternalServer("Failed to fetch GitHub installation access token.")
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode >= 300 {
		var ghErr struct {
			Message string `json:"message"`
		}
		msg := string(body)
		if json.Unmarshal(body, &ghErr) == nil && ghErr.Message != "" {
			msg = ghErr.Message
		}
		full := fmt.Sprintf("Failed to fetch GitHub installation access token. GitHub API Error: %d - %s", res.StatusCode, msg)
		if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden || res.StatusCode == http.StatusNotFound {
			return nil, errutil.BadRequest("%s", full)
		}
		return nil, errutil.InternalServer("%s", full)
	}
	var token githubToken
	if err := json.Unmarshal(body, &token); err != nil || res.StatusCode != http.StatusCreated || token.Token == "" {
		return nil, errutil.InternalServer("Failed to fetch GitHub installation access token.")
	}
	return &token, nil
}

// signAppJWT signs the short-lived JWT a GitHub App authenticates with, backdated for clock skew.
func signAppJWT(appID, privateKey string) (string, error) {
	key, err := jwt.ParseRSAPrivateKeyFromPEM([]byte(privateKey))
	if err != nil {
		return "", err
	}
	now := time.Now()
	return jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.RegisteredClaims{
		Issuer: appID, IssuedAt: jwt.NewNumericDate(now.Add(-5 * time.Second)), ExpiresAt: jwt.NewNumericDate(now.Add(60 * time.Second)),
	}).SignedString(key)
}

func githubSecrets(in Inputs) []string {
	appID, _ := num(in, "appId")
	installationID, _ := num(in, "installationId")
	return []string{str(in, "privateKey"), strconv.FormatInt(int64(appID), 10), strconv.FormatInt(int64(installationID), 10)}
}

func (g Github) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	if _, err := g.installationToken(ctx, in); err != nil {
		return connectFailed(errorMessage(err), githubSecrets(in)...)
	}
	return nil
}

func (g Github) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	token, err := g.installationToken(ctx, req.Inputs)
	if err != nil {
		return nil, createFailed(errorMessage(err), githubSecrets(req.Inputs)...)
	}
	return &Issued{
		EntityID: randomString(alphaNumeric, 32),
		Data: map[string]any{
			"TOKEN": token.Token, "EXPIRES_AT": token.ExpiresAt, "PERMISSIONS": token.Permissions,
			"REPOSITORY_SELECTION": token.RepositorySelection,
		},
	}, nil
}

// Revoke is a no-op: the token is not stored, so it cannot be revoked, and expires within an hour.
func (Github) Revoke(_ context.Context, req RevokeRequest) (string, error) { return req.EntityID, nil }

func (Github) Renew(context.Context, Inputs, string, time.Time, string) (string, error) {
	return "", errutil.BadRequest("Github dynamic secret does not support renewal")
}

func (Github) PersistedLeaseFields() []string { return nil }

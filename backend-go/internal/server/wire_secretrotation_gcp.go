package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/gcp"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/gcpserviceaccountkey"
)

const (
	rotationGCPKeysBase = "https://iam.googleapis.com/v1/projects/-/serviceAccounts/"
	rotationGCPScope    = "https://www.googleapis.com/auth/cloud-platform"
)

// rotationGCPIAM calls the Google IAM API for the service account key rotation, signed in as the app connection.
type rotationGCPIAM struct {
	deps       *registry.RouteDeps
	connection *appconnmodels.Revealed
}

func (g *rotationGCPIAM) keysURL(email string) string {
	return rotationGCPKeysBase + url.PathEscape(email) + "/keys"
}

func (g *rotationGCPIAM) CreateKey(ctx context.Context, email string) (gcpserviceaccountkey.CreatedKey, error) {
	var out struct {
		Name           string `json:"name"`
		PrivateKeyData string `json:"privateKeyData"`
	}
	if err := g.call(ctx, http.MethodPost, g.keysURL(email), strings.NewReader("{}"), &out); err != nil {
		return gcpserviceaccountkey.CreatedKey{}, err
	}
	return gcpserviceaccountkey.CreatedKey{Name: out.Name, PrivateKeyData: out.PrivateKeyData}, nil
}

func (g *rotationGCPIAM) DeleteKey(ctx context.Context, email, keyID string) error {
	return g.call(ctx, http.MethodDelete, g.keysURL(email)+"/"+url.PathEscape(keyID), nil, nil)
}

// Authenticate reports an OAuth refusal as google-auth-library does: "<error>: <error_description>".
func (g *rotationGCPIAM) Authenticate(ctx context.Context, keyFile []byte) error {
	config, err := google.JWTConfigFromJSON(keyFile, rotationGCPScope)
	if err != nil {
		return err
	}
	ctx = context.WithValue(ctx, oauth2.HTTPClient, g.deps.HTTPClient)
	_, err = config.TokenSource(ctx).Token()
	var retrieve *oauth2.RetrieveError
	if errors.As(err, &retrieve) && retrieve.ErrorCode != "" {
		if retrieve.ErrorDescription == "" {
			return errors.New(retrieve.ErrorCode)
		}
		return errors.New(retrieve.ErrorCode + ": " + retrieve.ErrorDescription)
	}
	return err
}

func (g *rotationGCPIAM) call(ctx context.Context, method, endpoint string, body io.Reader, out any) error {
	token, err := gcp.AccessToken(ctx, g.deps, g.connection)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := g.deps.HTTPClient.Do(req)
	if err != nil {
		return &gcpserviceaccountkey.APIError{Message: err.Error()}
	}
	defer res.Body.Close() //nolint:errcheck // The response body is read-only.
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		if out == nil {
			return nil
		}
		return json.NewDecoder(res.Body).Decode(out)
	}
	var data struct {
		Error struct {
			Status  string `json:"status"`
			Message string `json:"message"`
			Details []struct {
				Type   string `json:"@type"`
				Reason string `json:"reason"`
			} `json:"details"`
		} `json:"error"`
	}
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	_ = json.Unmarshal(raw, &data)
	apiErr := &gcpserviceaccountkey.APIError{Status: res.StatusCode, GoogleStatus: data.Error.Status, Message: data.Error.Message}
	if apiErr.Message == "" {
		apiErr.Message = "Request failed with status code " + strconv.Itoa(res.StatusCode)
	}
	for _, d := range data.Error.Details {
		if d.Type == "type.googleapis.com/google.rpc.ErrorInfo" {
			apiErr.Reason = d.Reason
			break
		}
	}
	return apiErr
}

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/azureclientsecrets"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/azureclientsecret"
)

const rotationGraphApplications = "https://graph.microsoft.com/v1.0/applications/"

// rotationAzureGraph calls Microsoft Graph and the Entra ID token endpoint for the Azure client
// secret rotation, signed in as the app connection.
type rotationAzureGraph struct {
	deps       *registry.RouteDeps
	connection *appconnmodels.Revealed
}

func (g *rotationAzureGraph) AddPassword(ctx context.Context, objectID, displayName string, endDateTime time.Time) (string, string, error) {
	body := map[string]any{"passwordCredential": map[string]string{
		"displayName": displayName, "endDateTime": endDateTime.UTC().Format("2006-01-02T15:04:05.000Z"),
	}}
	var out struct {
		KeyID      string `json:"keyId"`
		SecretText string `json:"secretText"`
	}
	if err := g.graph(ctx, http.MethodPost, rotationGraphApplications+url.PathEscape(objectID)+"/addPassword", body, &out); err != nil {
		return "", "", err
	}
	if out.KeyID == "" || out.SecretText == "" {
		return "", "", errors.New("Invalid response from Azure: missing secretText or keyId.")
	}
	return out.KeyID, out.SecretText, nil
}

func (g *rotationAzureGraph) ListPasswordKeyIDs(ctx context.Context, objectID string) ([]string, error) {
	var out struct {
		Value []struct {
			KeyID string `json:"keyId"`
		} `json:"value"`
	}
	if err := g.graph(ctx, http.MethodGet, rotationGraphApplications+url.PathEscape(objectID)+"/passwordCredentials", nil, &out); err != nil {
		return nil, err
	}
	ids := make([]string, len(out.Value))
	for i, c := range out.Value {
		ids[i] = c.KeyID
	}
	return ids, nil
}

func (g *rotationAzureGraph) RemovePassword(ctx context.Context, objectID, keyID string) error {
	return g.graph(ctx, http.MethodPost, rotationGraphApplications+url.PathEscape(objectID)+"/removePassword", map[string]string{"keyId": keyID}, nil)
}

func (g *rotationAzureGraph) CheckClientSecret(ctx context.Context, clientID, clientSecret string) error {
	tenantID := g.connection.Credentials.String("tenantId")
	if tenantID == "" {
		tenantID = "common"
	}
	form := url.Values{
		"grant_type": {"client_credentials"}, "client_id": {clientID}, "client_secret": {clientSecret},
		"scope": {"https://graph.microsoft.com/.default"},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://login.microsoftonline.com/"+url.PathEscape(tenantID)+"/oauth2/v2.0/token", strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return g.do(req, nil)
}

func (g *rotationAzureGraph) graph(ctx context.Context, method, endpoint string, payload, out any) error {
	token, err := azureclientsecrets.Token(ctx, g.deps, g.connection)
	if err != nil {
		return err
	}
	var body io.Reader
	if payload != nil {
		data, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	return g.do(req, out)
}

// do sends the request and returns the message Azure put in a failed response, the way the TS
// factory reads an Axios error: the Graph error message, the OAuth error_description, else the status.
func (g *rotationAzureGraph) do(req *http.Request, out any) error {
	res, err := g.deps.HTTPClient.Do(req)
	if err != nil {
		return &azureclientsecret.GraphError{Message: err.Error()}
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
			Message string `json:"message"`
		} `json:"error"`
		Description string `json:"error_description"`
	}
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	_ = json.Unmarshal(raw, &data)
	message := data.Error.Message
	if message == "" {
		message = data.Description
	}
	if message == "" {
		message = "Request failed with status code " + strconv.Itoa(res.StatusCode)
	}
	return &azureclientsecret.GraphError{Message: message}
}

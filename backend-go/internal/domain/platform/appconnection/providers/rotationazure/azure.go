package rotationazure

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const graph = "https://graph.microsoft.com/v1.0/applications"

type provider struct {
	client *http.Client
	name   string
}

type credentials struct {
	id, secret, tenant, objectID, keyID string
}

type config struct {
	ObjectID string `json:"objectId"`
}

type generated struct {
	KeyID     string    `json:"keyId"`
	Secret    string    `json:"clientSecret"`
	CreatedAt time.Time `json:"createdAt"`
}

func New(client *http.Client) registry.RotationProviderFactory {
	return func(c *models.AppConnection) registry.RotationProvider {
		return &provider{client: client, name: c.Record().Name}
	}
}

func readCredentials(input models.Credentials) (credentials, error) {
	get := func(key string) string {
		if value, ok := input[key].(string); ok {
			return value
		}
		return ""
	}
	out := credentials{id: get("clientId"), secret: get("clientSecret"), tenant: get("tenantId"), objectID: get("applicationObjectId"), keyID: get("clientSecretKeyId")}
	if out.id == "" || out.secret == "" || out.tenant == "" {
		return credentials{}, errutil.BadRequest("Failed to parse credentials for azure-client-secret connection")
	}
	return out, nil
}

func (p *provider) IssueInitial(ctx context.Context, input models.Credentials, interval int) (*registry.InitialRotation, error) {
	creds, err := readCredentials(input)
	if err != nil {
		return nil, err
	}
	if creds.keyID == "" {
		return nil, errutil.BadRequest("Client Secret Key ID is required when enabling credential rotation.")
	}
	token, err := p.token(ctx, &creds)
	if err != nil {
		return nil, err
	}
	objectID := creds.objectID
	if objectID == "" {
		var found struct {
			Value []struct {
				ID string `json:"id"`
			} `json:"value"`
		}
		query := url.Values{"$filter": {"appId eq '" + strings.ReplaceAll(creds.id, "'", "''") + "'"}, "$select": {"id"}}
		if err := p.graph(ctx, http.MethodGet, graph+"?"+query.Encode(), token, nil, &found,
			"Failed to look up Azure AD application object ID for clientId "+creds.id); err != nil {
			return nil, err
		}
		if len(found.Value) == 0 || found.Value[0].ID == "" {
			return nil, errutil.BadRequest("Could not find Azure AD application for clientId %s. Ensure the app registration has Application.ReadWrite.OwnedBy permission.", creds.id)
		}
		objectID = found.Value[0].ID
	}
	if err := p.graph(ctx, http.MethodGet, graph+"/"+url.PathEscape(objectID), token, nil, nil,
		"Failed to access Azure AD application "+objectID); err != nil {
		return nil, err
	}
	issued, err := p.add(ctx, token, objectID, interval, 0)
	if err != nil {
		return nil, err
	}
	creds.secret = issued.Secret
	freshToken, err := p.token(ctx, &creds)
	if err != nil {
		return nil, err
	}
	configJSON, err := json.Marshal(config{ObjectID: objectID})
	if err != nil {
		return nil, err
	}
	first, err := json.Marshal(issued)
	if err != nil {
		return nil, err
	}
	updated := maps.Clone(input)
	updated["clientSecret"], updated["applicationObjectId"] = issued.Secret, objectID
	return &registry.InitialRotation{
		Config: configJSON, Generated: [models.GeneratedCredentialSlots]json.RawMessage{first}, Credentials: updated,
		AfterCommit: func(ctx context.Context) error { return p.remove(ctx, freshToken, objectID, creds.keyID) },
	}, nil
}

func (p *provider) Issue(ctx context.Context, raw json.RawMessage, input models.Credentials, interval, slot int) (json.RawMessage, models.Credentials, error) {
	c, err := readConfig(raw)
	if err != nil {
		return nil, nil, err
	}
	creds, err := readCredentials(input)
	if err != nil {
		return nil, nil, err
	}
	token, err := p.token(ctx, &creds)
	if err != nil {
		return nil, nil, err
	}
	issued, err := p.add(ctx, token, c.ObjectID, interval, slot)
	if err != nil {
		return nil, nil, err
	}
	payload, err := json.Marshal(issued)
	if err != nil {
		return nil, nil, err
	}
	updated := maps.Clone(input)
	updated["clientSecret"] = issued.Secret
	return payload, updated, nil
}

func (p *provider) Revoke(ctx context.Context, rawConfig, rawGenerated json.RawMessage, input models.Credentials) error {
	var retired generated
	if err := json.Unmarshal(rawGenerated, &retired); err != nil {
		return err
	}
	if retired.KeyID == "" {
		return nil
	}
	c, err := readConfig(rawConfig)
	if err != nil {
		return err
	}
	creds, err := readCredentials(input)
	if err != nil {
		return err
	}
	token, err := p.token(ctx, &creds)
	if err != nil {
		return err
	}
	return p.remove(ctx, token, c.ObjectID, retired.KeyID)
}

func readConfig(raw json.RawMessage) (config, error) {
	var c config
	if err := json.Unmarshal(raw, &c); err != nil || c.ObjectID == "" {
		return config{}, errutil.BadRequest("Invalid Azure client secret rotation configuration")
	}
	return c, nil
}

func (p *provider) token(ctx context.Context, c *credentials) (string, error) {
	form := url.Values{"client_id": {c.id}, "client_secret": {c.secret}, "grant_type": {"client_credentials"}, "scope": {"https://graph.microsoft.com/.default"}}
	uri := "https://login.microsoftonline.com/" + url.PathEscape(c.tenant) + "/oauth2/v2.0/token"
	for attempt := range 4 {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, uri, strings.NewReader(form.Encode()))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		var out struct {
			AccessToken string `json:"access_token"`
		}
		detail, err := p.do(req, &out)
		if err == nil && out.AccessToken != "" {
			return out.AccessToken, nil
		}
		if attempt < 3 && strings.Contains(detail, "AADSTS7000215") {
			if err := pause(ctx, attempt); err != nil {
				return "", err
			}
			continue
		}
		if detail != "" {
			return "", errutil.BadRequest("Failed to obtain Graph API token for self-rotation: %s", detail)
		}
		return "", errutil.BadRequest("Failed to obtain Graph API token for self-rotation")
	}
	return "", errutil.BadRequest("Failed to obtain Graph API token for self-rotation")
}

func (p *provider) add(ctx context.Context, token, objectID string, interval, slot int) (*generated, error) {
	now := time.Now().UTC().Truncate(time.Millisecond)
	body := map[string]any{"passwordCredential": map[string]string{
		"displayName": fmt.Sprintf("Infisical Managed Credential (%s) [%d] - %s", now.Format("01-02-2006"), slot+1, p.name),
		"endDateTime": now.AddDate(0, 0, interval*2+3).Format("2006-01-02T15:04:05.000Z"),
	}}
	var out struct {
		KeyID  string `json:"keyId"`
		Secret string `json:"secretText"`
	}
	if err := p.graph(ctx, http.MethodPost, graph+"/"+url.PathEscape(objectID)+"/addPassword", token, body, &out,
		"Failed to create client secret on Azure AD app "+objectID); err != nil {
		return nil, err
	}
	if out.KeyID == "" || out.Secret == "" {
		return nil, errutil.BadRequest("Invalid response from Azure: missing secretText or keyId.")
	}
	return &generated{KeyID: out.KeyID, Secret: out.Secret, CreatedAt: now}, nil
}

func (p *provider) remove(ctx context.Context, token, objectID, keyID string) error {
	uri := graph + "/" + url.PathEscape(objectID)
	var list struct {
		PasswordCredentials []struct {
			KeyID string `json:"keyId"`
		} `json:"passwordCredentials"`
	}
	if err := p.graph(ctx, http.MethodGet, uri+"?$select=passwordCredentials", token, nil, &list,
		"Failed to list password credentials on app "+objectID); err != nil {
		return nil //nolint:nilerr // Azure treats an unverifiable key as absent; keep the credential.
	}
	for _, existing := range list.PasswordCredentials {
		if existing.KeyID == keyID {
			return p.graph(ctx, http.MethodPost, uri+"/removePassword", token, map[string]string{"keyId": keyID}, nil,
				fmt.Sprintf("Failed to revoke client secret keyId=%s from app %s", keyID, objectID))
		}
	}
	return nil
}

func (p *provider) graph(ctx context.Context, method, uri, token string, payload, out any, description string) error {
	var data []byte
	if payload != nil {
		var err error
		data, err = json.Marshal(payload)
		if err != nil {
			return err
		}
	}
	for attempt := range 4 {
		req, err := http.NewRequestWithContext(ctx, method, uri, bytes.NewReader(data))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		detail, err := p.do(req, out)
		if err == nil {
			return nil
		}
		if method == http.MethodPost && attempt < 3 && strings.Contains(detail, "concurrent requests") {
			if err := pause(ctx, attempt); err != nil {
				return err
			}
			continue
		}
		if detail == "" {
			detail = "Unable to validate connection"
		}
		return errutil.BadRequest("%s: %s", description, detail)
	}
	return errutil.BadRequest("%s: Unable to validate connection", description)
}

func (p *provider) do(req *http.Request, out any) (string, error) {
	res, err := p.client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close() //nolint:errcheck // Response reads report their own errors.
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		var failure struct {
			Description string `json:"error_description"`
			Error       struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		detail := ""
		if err := json.NewDecoder(res.Body).Decode(&failure); err == nil {
			detail = failure.Description
			if detail == "" {
				detail = failure.Error.Message
			}
		}
		if detail == "" {
			detail = fmt.Sprintf("Request failed with status code %d", res.StatusCode)
		}
		return detail, fmt.Errorf("unexpected Azure status %d", res.StatusCode)
	}
	if out == nil {
		_, err := io.Copy(io.Discard, res.Body)
		return "", err
	}
	return "", json.NewDecoder(res.Body).Decode(out)
}

func pause(ctx context.Context, attempt int) error {
	timer := time.NewTimer(2 * time.Second << attempt)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

package providers

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const elasticPasswordCharset = redisPasswordCharset

// ElasticSearch issues native realm users through the security API. Leases cannot be renewed.
type ElasticSearch struct {
	Dial DialFunc
}

type elasticInputs struct {
	baseURL               string
	roles                 []string
	authType              string
	username, password    string
	apiKey, apiKeyID      string
	ca                    string
	sslRejectUnauthorized bool
}

func parseElasticInputs(in Inputs) (*elasticInputs, error) {
	host := strings.TrimSpace(str(in, "host"))
	if host == "" {
		return nil, errutil.Invalid("String must contain at least 1 character(s)", "host")
	}
	port, ok := num(in, "port")
	if !ok {
		return nil, errutil.Invalid("Required", "port")
	}
	roles := strList(in, "roles")
	if len(roles) == 0 {
		return nil, errutil.Invalid("Array must contain at least 1 element(s)", "roles")
	}
	auth, _ := in["auth"].(map[string]any)
	p := &elasticInputs{
		baseURL: host + ":" + strconv.Itoa(int(port)), roles: roles, authType: str(auth, "type"),
		username: strings.TrimSpace(str(auth, "username")), password: strings.TrimSpace(str(auth, "password")),
		apiKey: strings.TrimSpace(str(auth, "apiKey")), apiKeyID: strings.TrimSpace(str(auth, "apiKeyId")),
		ca: str(in, "ca"), sslRejectUnauthorized: boolean(in, "sslRejectUnauthorized", true),
	}
	if p.authType != "user" && p.authType != "api-key" {
		return nil, errutil.Invalid("Invalid discriminator value. Expected 'user' | 'api-key'", "auth", "type")
	}
	if _, err := url.Parse(p.baseURL); err != nil {
		return nil, errutil.Invalid("Invalid url", "host")
	}
	return p, nil
}

func (p *elasticInputs) secrets() []string {
	if p.authType == "api-key" {
		return []string{p.apiKey, p.apiKeyID}
	}
	return []string{p.username, p.password}
}

func (ElasticSearch) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseElasticInputs(in)
	if err != nil {
		return nil, err
	}
	out := Inputs{}
	for k, v := range in {
		out[k] = v
	}
	out["host"], out["sslRejectUnauthorized"] = strings.TrimSpace(str(in, "host")), p.sslRejectUnauthorized
	return out, nil
}

func (e ElasticSearch) do(ctx context.Context, p *elasticInputs, method, path string, body any) error {
	transport := &http.Transport{DialContext: e.Dial, ForceAttemptHTTP2: true}
	if p.ca != "" {
		pool, err := caPool(p.ca)
		if err != nil {
			return err
		}
		transport.TLSClientConfig = &tls.Config{RootCAs: pool, InsecureSkipVerify: !p.sslRejectUnauthorized, MinVersion: tls.VersionTLS12} //nolint:gosec // the dynamic secret turned verification off
	}
	client := &http.Client{Transport: transport, Timeout: 30 * time.Second}
	defer transport.CloseIdleConnections()

	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(p.baseURL, "/")+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if p.authType == "api-key" {
		req.Header.Set("Authorization", "ApiKey "+base64.StdEncoding.EncodeToString([]byte(p.apiKeyID+":"+p.apiKey)))
	} else {
		req.SetBasicAuth(p.username, p.password)
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close() //nolint:errcheck // read-only
	if res.StatusCode < 300 {
		return nil
	}
	return elasticError(res)
}

// elasticError reads like the JS client's ResponseError message: "<type>: <reason>".
func elasticError(res *http.Response) error {
	var parsed struct {
		Error struct {
			Type   string `json:"type"`
			Reason string `json:"reason"`
		} `json:"error"`
	}
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if json.Unmarshal(raw, &parsed) == nil && parsed.Error.Type != "" {
		return fmt.Errorf("%s: %s", parsed.Error.Type, parsed.Error.Reason)
	}
	return fmt.Errorf("Response Error: status %d", res.StatusCode) //nolint:staticcheck // mirrors the JS client message
}

func (e ElasticSearch) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	p, err := parseElasticInputs(in)
	if err != nil {
		return err
	}
	if err := e.do(ctx, p, http.MethodGet, "/", nil); err != nil {
		return connectFailed(err, p.secrets()...)
	}
	return nil
}

func (e ElasticSearch) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseElasticInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	username, err := generateUsername(req, usernameOptions{})
	if err != nil {
		return nil, err
	}
	password := randomString(elasticPasswordCharset, 64)
	err = e.do(ctx, p, http.MethodPut, "/_security/user/"+url.PathEscape(username), map[string]any{
		"password": password, "full_name": "Managed by Infisical.com", "roles": p.roles,
	})
	if err != nil {
		return nil, createFailed(err, username, password)
	}
	return &Issued{EntityID: username, Data: map[string]any{"DB_USERNAME": username, "DB_PASSWORD": password}}, nil
}

func (e ElasticSearch) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseElasticInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	if err := e.do(ctx, p, http.MethodDelete, "/_security/user/"+url.PathEscape(req.EntityID), nil); err != nil {
		return "", revokeFailed(err, req.EntityID)
	}
	return req.EntityID, nil
}

func (ElasticSearch) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (ElasticSearch) PersistedLeaseFields() []string { return nil }

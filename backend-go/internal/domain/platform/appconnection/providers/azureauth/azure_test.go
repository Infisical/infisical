package azureauth

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/egress"
)

type localTransport struct {
	upstream *url.URL
	next     http.RoundTripper
}

func (t localTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	local := req.Clone(req.Context())
	local.URL.Host, local.URL.Scheme = t.upstream.Host, t.upstream.Scheme
	return t.next.RoundTrip(local)
}

func TestCertificateAndManagedIdentityTokenGrants(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	privateKey := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}))
	tenant, clientID, id, org := uuid.NewString(), uuid.NewString(), uuid.New(), uuid.New()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		assert.Equal(t, "/"+tenant+"/oauth2/v2.0/token", req.URL.Path)
		assert.NoError(t, req.ParseForm())
		assert.Equal(t, "client_credentials", req.Form.Get("grant_type"))
		assert.Equal(t, clientID, req.Form.Get("client_id"))
		assert.Equal(t, "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", req.Form.Get("client_assertion_type"))
		assert.Empty(t, req.Form.Get("client_secret"))
		if assertion := req.Form.Get("client_assertion"); assertion != "managed-assertion" {
			payload, signature, ok := strings.Cut(assertion[strings.Index(assertion, ".")+1:], ".")
			if !assert.True(t, ok) || !assert.NotEmpty(t, payload) {
				return
			}
			raw, err := base64.RawURLEncoding.DecodeString(signature)
			assert.NoError(t, err)
			digest := sha256.Sum256([]byte(assertion[:strings.LastIndex(assertion, ".")]))
			assert.NoError(t, rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA256, digest[:], raw))
		}
		_, _ = fmt.Fprint(w, `{"access_token":"token","expires_in":3600}`)
	}))
	t.Cleanup(upstream.Close)
	target, err := url.Parse(upstream.URL)
	require.NoError(t, err)
	deps := &registry.Deps{
		HTTPClient: &http.Client{Transport: localTransport{upstream: target, next: (egress.Policy{AllowInternal: true}).HTTPClient(0).Transport}},
		SignOIDCToken: func(_ context.Context, gotID, gotOrg uuid.UUID, project, audience string) (string, error) {
			assert.Equal(t, id, gotID)
			assert.Equal(t, org, gotOrg)
			assert.Equal(t, "project", project)
			assert.Equal(t, Audience, audience)
			return "managed-assertion", nil
		},
	}
	client := Client{Scope: Graph + "/.default"}
	in := &registry.ValidateInput{Method: Certificate, Credentials: models.Credentials{"clientId": clientID, "tenantId": tenant,
		"certificateBody": base64.StdEncoding.EncodeToString([]byte("test cert")), "privateKey": privateKey}}
	out, err := client.Validate(t.Context(), deps, in)
	require.NoError(t, err)
	require.Equal(t, "token", out.String("accessToken"))
	in.Credentials["privateKey"] = "invalid"
	_, err = client.Validate(t.Context(), deps, in)
	require.ErrorContains(t, err, "Invalid private key format")

	in.Method = ManagedIdentity
	in.Credentials = models.Credentials{"clientId": clientID, "tenantId": tenant}
	out, err = client.Validate(t.Context(), deps, in)
	require.NoError(t, err)
	require.Empty(t, out.String("accessToken"))
	in.ConnectionID, in.OrgID, in.ProjectID = id, org, "project"
	out, err = client.Validate(t.Context(), deps, in)
	require.NoError(t, err)
	require.Equal(t, "token", out.String("accessToken"))
	deps.SignOIDCToken = nil
	_, err = client.Validate(t.Context(), deps, in)
	require.ErrorContains(t, err, "Azure managed identity requires the OIDC issuer")
}

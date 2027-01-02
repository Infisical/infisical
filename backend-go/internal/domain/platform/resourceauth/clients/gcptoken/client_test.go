package gcptoken

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
)

const (
	testAudience       = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b"
	testServiceAccount = "runner@my-project.iam.gserviceaccount.com"
	testKeyID          = "key-1"
)

var (
	testNow          = time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	testLoginContext = models.LoginContext{ResourceID: testAudience, OrgID: "org-1", ResourceName: "gw"}
)

// signer is an RSA key with the certificate Google would publish for it.
type signer struct {
	key     *rsa.PrivateKey
	certPEM string
}

func newSigner(t *testing.T) signer {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "signer"},
		NotBefore: testNow.Add(-time.Hour), NotAfter: testNow.Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("create certificate: %v", err)
	}
	return signer{key: key, certPEM: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))}
}

func (s signer) sign(t *testing.T, kid string, claims jwt.MapClaims) string {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	if kid != "" {
		token.Header["kid"] = kid
	}
	signed, err := token.SignedString(s.key)
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	return signed
}

// fakeGoogle answers certificate requests by URL and records them.
type fakeGoogle struct {
	certs        map[string]map[string]string
	status       int
	cacheControl string
	err          error
	requested    []string
}

func (f *fakeGoogle) Do(req *http.Request) (*http.Response, error) {
	f.requested = append(f.requested, req.URL.String())
	if f.err != nil {
		return nil, f.err
	}
	status := f.status
	if status == 0 {
		status = http.StatusOK
	}
	body, _ := json.Marshal(f.certs[req.URL.String()])
	header := http.Header{}
	header.Set("Cache-Control", f.cacheControl)
	return &http.Response{StatusCode: status, Header: header, Body: io.NopCloser(bytes.NewReader(body))}, nil
}

func newTestClient(google *fakeGoogle) *Client {
	client := New(slog.New(slog.NewTextHandler(io.Discard, nil)), google)
	client.now = func() time.Time { return testNow }
	return client
}

func wantRefusal(t *testing.T, err error, reason models.LoginFailureReason, message string) {
	t.Helper()
	var refusal *models.LoginRefusalError
	if !errors.As(err, &refusal) {
		t.Fatalf("got %v, want a login refusal", err)
	}
	if refusal.Reason != reason || (message != "" && refusal.Message != message) {
		t.Fatalf("got %s %q, want %s %q", refusal.Reason, refusal.Message, reason, message)
	}
	if refusal.Details["resourceId"] != testAudience || refusal.Details["orgId"] != "org-1" || refusal.Details["resourceName"] != "gw" {
		t.Fatalf("refusal details %v do not name the resource", refusal.Details)
	}
}

func idTokenClaims() jwt.MapClaims {
	return jwt.MapClaims{
		"iss": googleIssuer, "aud": testAudience, "sub": "1234567890", "email": testServiceAccount,
		"iat": testNow.Add(-time.Minute).Unix(), "exp": testNow.Add(time.Hour).Unix(),
		"google": map[string]any{"compute_engine": map[string]any{"project_id": "my-project", "zone": "us-east1-b"}},
	}
}

func TestVerify_GceIDToken(t *testing.T) {
	google := newSigner(t)
	server := &fakeGoogle{certs: map[string]map[string]string{googleCertsURL: {testKeyID: google.certPEM}}, cacheControl: "public, max-age=3600"}
	client := newTestClient(server)

	caller, err := client.Verify(context.Background(), models.GcpAuthGce, google.sign(t, testKeyID, idTokenClaims()), testAudience, testLoginContext)
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	want := models.GcpCaller{Email: testServiceAccount, HasComputeEngine: true, ProjectID: "my-project", Zone: "us-east1-b"}
	if caller != want {
		t.Fatalf("got %+v, want %+v", caller, want)
	}

	withoutInstance := idTokenClaims()
	delete(withoutInstance, "google")
	caller, err = client.Verify(context.Background(), models.GcpAuthGce, google.sign(t, testKeyID, withoutInstance), testAudience, testLoginContext)
	if err != nil || caller != (models.GcpCaller{Email: testServiceAccount}) {
		t.Fatalf("a token without instance details still proves the service account, got %+v, %v", caller, err)
	}
	if len(server.requested) != 1 {
		t.Fatalf("Google's certificates are cached for max-age, got %d fetches", len(server.requested))
	}

	client.now = func() time.Time { return testNow.Add(2 * time.Hour) }
	_, _ = client.Verify(context.Background(), models.GcpAuthGce, google.sign(t, testKeyID, idTokenClaims()), testAudience, testLoginContext)
	if len(server.requested) != 2 {
		t.Fatalf("the certificates are fetched again once max-age has passed, got %d fetches", len(server.requested))
	}
}

func TestVerify_GceIDTokenRefusals(t *testing.T) {
	google, other := newSigner(t), newSigner(t)
	with := func(change func(jwt.MapClaims)) jwt.MapClaims {
		claims := idTokenClaims()
		change(claims)
		return claims
	}
	cases := map[string]struct {
		token   string
		reason  models.LoginFailureReason
		message string
	}{
		"not a JWT": {"not-a-jwt", models.ReasonGcpMalformedToken, malformedTokenMessage},
		"no email (format=standard)": {
			google.sign(t, testKeyID, with(func(c jwt.MapClaims) { delete(c, "email") })), models.ReasonGcpMissingEmailClaim, missingEmailMessage,
		},
		"another audience": {
			google.sign(t, testKeyID, with(func(c jwt.MapClaims) { c["aud"] = "someone-else" })), models.ReasonGcpTokenAudienceRejected,
			"Access denied: the GCP token was issued for a different audience. Request it with this gateway's ID (" + testAudience + ") as the audience.",
		},
		"signed by another key": {other.sign(t, testKeyID, idTokenClaims()), models.ReasonGcpTokenRejected, tokenRejectedMessage},
		"unknown key id":        {google.sign(t, "key-2", idTokenClaims()), models.ReasonGcpTokenRejected, tokenRejectedMessage},
		"expired": {
			google.sign(t, testKeyID, with(func(c jwt.MapClaims) { c["exp"] = testNow.Add(-time.Hour).Unix() })), models.ReasonGcpTokenRejected, tokenRejectedMessage,
		},
		"another issuer": {
			google.sign(t, testKeyID, with(func(c jwt.MapClaims) { c["iss"] = "https://evil.example.com" })), models.ReasonGcpTokenRejected, tokenRejectedMessage,
		},
		"no issued-at": {
			google.sign(t, testKeyID, with(func(c jwt.MapClaims) { delete(c, "iat") })), models.ReasonGcpTokenRejected, tokenRejectedMessage,
		},
		"lives longer than a day": {
			google.sign(t, testKeyID, with(func(c jwt.MapClaims) { c["exp"] = testNow.Add(48 * time.Hour).Unix() })), models.ReasonGcpTokenRejected, tokenRejectedMessage,
		},
		"HS256 with the certificate as the secret": {
			func() string {
				token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, idTokenClaims()).SignedString([]byte(google.certPEM))
				if err != nil {
					t.Fatalf("sign: %v", err)
				}
				return token
			}(), models.ReasonGcpTokenRejected, tokenRejectedMessage,
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			client := newTestClient(&fakeGoogle{certs: map[string]map[string]string{googleCertsURL: {testKeyID: google.certPEM}}})
			_, err := client.Verify(context.Background(), models.GcpAuthGce, tc.token, testAudience, testLoginContext)
			wantRefusal(t, err, tc.reason, tc.message)
		})
	}
}

func TestVerify_GoogleUnreachable(t *testing.T) {
	google := newSigner(t)
	for name, server := range map[string]*fakeGoogle{
		"connection fails": {err: errors.New("dial tcp: i/o timeout")},
		"answers 503":      {status: http.StatusServiceUnavailable},
	} {
		t.Run(name, func(t *testing.T) {
			client := newTestClient(server)
			_, err := client.Verify(context.Background(), models.GcpAuthGce, google.sign(t, testKeyID, idTokenClaims()), testAudience, testLoginContext)
			wantRefusal(t, err, models.ReasonGcpTokenVerificationFailed, googleUnreachedMessage)

			iam := jwt.MapClaims{"sub": testServiceAccount, "aud": testAudience, "exp": testNow.Add(time.Hour).Unix()}
			_, err = client.Verify(context.Background(), models.GcpAuthIam, google.sign(t, testKeyID, iam), testAudience, testLoginContext)
			wantRefusal(t, err, models.ReasonGcpTokenVerificationFailed, googleUnreachedMessage)
		})
	}
}

func TestVerify_IamSignedJWT(t *testing.T) {
	account, other := newSigner(t), newSigner(t)
	certsURL := serviceAccountCertsURL + "runner@my-project.iam.gserviceaccount.com"
	newServer := func() *fakeGoogle {
		return &fakeGoogle{certs: map[string]map[string]string{certsURL: {testKeyID: account.certPEM}}}
	}
	claims := func(change func(jwt.MapClaims)) jwt.MapClaims {
		c := jwt.MapClaims{"sub": testServiceAccount, "aud": testAudience, "exp": testNow.Add(time.Hour).Unix()}
		if change != nil {
			change(c)
		}
		return c
	}

	server := newServer()
	caller, err := newTestClient(server).Verify(context.Background(), models.GcpAuthIam, account.sign(t, testKeyID, claims(nil)), testAudience, testLoginContext)
	if err != nil || caller != (models.GcpCaller{Email: testServiceAccount}) {
		t.Fatalf("got %+v, %v; want the signing service account", caller, err)
	}
	if len(server.requested) != 1 || server.requested[0] != certsURL {
		t.Fatalf("the service account's own certificates are fetched, got %v", server.requested)
	}

	cases := map[string]struct {
		token     string
		reason    models.LoginFailureReason
		message   string
		noRequest bool
	}{
		"another audience": {
			account.sign(t, testKeyID, claims(func(c jwt.MapClaims) { c["aud"] = "someone-else" })), models.ReasonGcpTokenAudienceRejected, "", true,
		},
		"no key id": {account.sign(t, "", claims(nil)), models.ReasonGcpTokenRejected, tokenRejectedMessage, true},
		"subject is not a service account": {
			account.sign(t, testKeyID, claims(func(c jwt.MapClaims) { c["sub"] = "../../oauth2/v1/certs" })), models.ReasonGcpTokenRejected, tokenRejectedMessage, true,
		},
		"key id the account does not have": {account.sign(t, "key-2", claims(nil)), models.ReasonGcpTokenRejected, tokenRejectedMessage, false},
		"signed by another key":            {other.sign(t, testKeyID, claims(nil)), models.ReasonGcpTokenRejected, tokenRejectedMessage, false},
		"expired": {
			account.sign(t, testKeyID, claims(func(c jwt.MapClaims) { c["exp"] = testNow.Add(-time.Minute).Unix() })), models.ReasonGcpTokenRejected, tokenRejectedMessage, false,
		},
		"no expiry": {
			account.sign(t, testKeyID, claims(func(c jwt.MapClaims) { delete(c, "exp") })), models.ReasonGcpTokenLifetimeRejected,
			"Access denied: the signed GCP service account token carries no expiry. It must carry an expiry no more than 12 hours ahead.", false,
		},
		"expires more than 12 hours ahead": {
			account.sign(t, testKeyID, claims(func(c jwt.MapClaims) { c["exp"] = testNow.Add(13 * time.Hour).Unix() })), models.ReasonGcpTokenLifetimeRejected,
			"Access denied: the signed GCP service account token expires more than 12 hours from now. It must carry an expiry no more than 12 hours ahead.", false,
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			server := newServer()
			_, err := newTestClient(server).Verify(context.Background(), models.GcpAuthIam, tc.token, testAudience, testLoginContext)
			wantRefusal(t, err, tc.reason, tc.message)
			if tc.noRequest && len(server.requested) != 0 {
				t.Fatalf("refused before asking Google, but requested %v", server.requested)
			}
		})
	}
}

func TestCacheMaxAge(t *testing.T) {
	for header, want := range map[string]time.Duration{
		"public, max-age=19204, must-revalidate, no-transform": 19204 * time.Second,
		"max-age=0":    0,
		"no-store":     0,
		"":             0,
		"max-age=soon": 0,
	} {
		if got := cacheMaxAge(header); got != want {
			t.Errorf("cacheMaxAge(%q) = %v, want %v", header, got, want)
		}
	}
}

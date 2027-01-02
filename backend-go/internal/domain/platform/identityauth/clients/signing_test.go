package clients

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// signer is an RSA key with the self-signed certificate a provider would publish for it.
type signer struct {
	key     *rsa.PrivateKey
	certDER []byte
}

func newSigner(t *testing.T) *signer {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "signer"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	return &signer{key: key, certDER: der}
}

func (s *signer) certPEM() string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.certDER}))
}

func (s *signer) certBase64() string { return base64.StdEncoding.EncodeToString(s.certDER) }

func (s *signer) sign(t *testing.T, kid string, claims jwt.MapClaims) string {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	token.Header["kid"] = kid
	signed, err := token.SignedString(s.key)
	if err != nil {
		t.Fatalf("SignedString: %v", err)
	}
	return signed
}

// fakeProvider answers each URL with the JSON registered for it, and records what was asked.
type fakeProvider struct {
	t         *testing.T
	responses map[string]any
	requested []string
}

func (f *fakeProvider) RoundTrip(req *http.Request) (*http.Response, error) {
	f.requested = append(f.requested, req.URL.String())
	body, ok := f.responses[req.URL.String()]
	if !ok {
		return &http.Response{StatusCode: http.StatusNotFound, Status: "404 Not Found", Body: http.NoBody, Request: req}, nil
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		f.t.Fatalf("Marshal: %v", err)
	}
	return &http.Response{StatusCode: http.StatusOK, Status: "200 OK", Body: io.NopCloser(bytes.NewReader(encoded)), Request: req}, nil
}

func (f *fakeProvider) client() *http.Client { return &http.Client{Transport: f} }

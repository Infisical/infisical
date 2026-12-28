package certificates_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// withUserAgent sends one request as another client would, in place of the harness's User-Agent.
func withUserAgent(userAgent string) api.RequestEditorFn {
	return func(_ context.Context, req *http.Request) error {
		req.Header.Set("User-Agent", userAgent)
		return nil
	}
}

// includeDeleted reads a deleted certificate. The generated parameter is a union the client
// cannot build, so the query is set on the request.
func includeDeleted(_ context.Context, req *http.Request) error {
	q := req.URL.Query()
	q.Set("includeDeleted", "true")
	req.URL.RawQuery = q.Encode()
	return nil
}

func verifyChain(t *testing.T, leaf *x509.Certificate, chain string) {
	t.Helper()
	roots, inter := x509.NewCertPool(), x509.NewCertPool()
	rest := []byte(chain)
	n := 0
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		c, err := x509.ParseCertificate(block.Bytes)
		require.NoError(t, err)
		n++
		if c.Subject.String() == c.Issuer.String() {
			roots.AddCert(c)
		} else {
			inter.AddCert(c)
		}
	}
	require.Equal(t, 2, n, "the chain should hold the intermediate and the root")
	_, err := leaf.Verify(x509.VerifyOptions{Roots: roots, Intermediates: inter, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}})
	require.NoError(t, err)
}

// newCSR is a PEM CSR on a fresh RSA-2048 key for a common name and DNS names.
func newCSR(t *testing.T, commonName string, dnsNames ...string) (string, *rsa.PublicKey) {
	t.Helper()
	return newCSRFrom(t, x509.CertificateRequest{Subject: pkix.Name{CommonName: commonName}, DNSNames: dnsNames})
}

// newCSRFrom is a PEM CSR on a fresh RSA-2048 key, signed with SHA-256, from a template
// that sets anything newCSR cannot, such as a repeated subject attribute or a raw extension.
func newCSRFrom(t *testing.T, tmpl x509.CertificateRequest) (string, *rsa.PublicKey) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	tmpl.SignatureAlgorithm = x509.SHA256WithRSA
	der, err := x509.CreateCertificateRequest(rand.Reader, &tmpl, key)
	require.NoError(t, err)
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der})), &key.PublicKey
}

// newECDSACSR is a PEM CSR on a fresh ECDSA P-256 key for a DNS name, signed with SHA-256.
func newECDSACSR(t *testing.T, name string) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		Subject:            pkix.Name{CommonName: name},
		DNSNames:           []string{name},
		SignatureAlgorithm: x509.ECDSAWithSHA256,
	}, key)
	require.NoError(t, err)
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der}))
}

// csrRequest is a request that carries a CSR instead of attributes, still asking for
// serverAuth for 30 days, which the CSR itself does not say.
func csrRequest(csr string) api.CreateCertificateJSONRequestBody {
	body := pki.ServerCertificate("unused")
	body.Attributes.CommonName, body.Attributes.AltNames = nil, nil
	body.Attributes.KeyAlgorithm = nil
	body.Csr = &csr
	return body
}

// datedRequest asks for the given validity dates instead of a TTL.
func datedRequest(body api.CreateCertificateJSONRequestBody, notBefore *time.Time, notAfter time.Time) api.CreateCertificateJSONRequestBody {
	body.Attributes.Ttl = nil
	if notBefore != nil {
		body.Attributes.NotBefore = new(notBefore.Format(time.RFC3339))
	}
	body.Attributes.NotAfter = new(notAfter.Format(time.RFC3339))
	return body
}

func readCert(t *testing.T, as *harness.Principal, id uuid.UUID) *api.GetCertificateResponse {
	t.Helper()
	res, err := as.API.GetCertificateWithResponse(t.Context(), id, nil)
	require.NoError(t, err)
	return res
}

// withSAN replaces the request's DNS names.
func withSAN(body api.CreateCertificateJSONRequestBody, names ...string) api.CreateCertificateJSONRequestBody {
	alt := make([]struct {
		Type  api.CreateCertificateJSONBodyAttributesAltNamesType `json:"type"`
		Value string                                              `json:"value"`
	}, 0, len(names))
	for _, n := range names {
		alt = append(alt, struct {
			Type  api.CreateCertificateJSONBodyAttributesAltNamesType `json:"type"`
			Value string                                              `json:"value"`
		}{Type: api.CreateCertificateJSONBodyAttributesAltNamesTypeDnsName, Value: n})
	}
	body.Attributes.AltNames = &alt
	return body
}

// withAltName adds a SAN of any type to the request's.
func withAltName(body api.CreateCertificateJSONRequestBody, sanType api.CreateCertificateJSONBodyAttributesAltNamesType, value string) api.CreateCertificateJSONRequestBody {
	alt := append(*body.Attributes.AltNames, struct {
		Type  api.CreateCertificateJSONBodyAttributesAltNamesType `json:"type"`
		Value string                                              `json:"value"`
	}{Type: sanType, Value: value})
	body.Attributes.AltNames = &alt
	return body
}

const crossOrgWhy = `Another organization's id answers exactly like an unknown one, so a caller can't
	tell that the id exists.`

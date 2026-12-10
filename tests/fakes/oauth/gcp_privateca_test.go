package oauth

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	fakeissuer "github.com/Infisical/infisical/tests/fakes/internal/issuer"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const (
	casPool         = "projects/p1/locations/us-central1/caPools/pool1"
	casCertificates = "/v1/" + casPool + "/certificates"
)

var casCert1 = GCPCertificateName(casPool, "cert-1")

type casCaller func(method, path, body string) (int, map[string]any)

// newCAService serves the fakes with pool seeded, and calls the CA Service with an
// impersonated token, as Infisical does.
func newCAService(t *testing.T, pool GCPCaPool) (casCaller, *GCPControlPlane) {
	t.Helper()
	fakes, cp := newGCP(t)
	pool.Name = casPool
	cp.CAService.Seed(t, SeedGCPCaPool(pool))
	token := impersonate(t, fakes)
	return func(method, path, body string) (int, map[string]any) {
		var r io.Reader
		if body != "" {
			r = strings.NewReader(body)
		}
		return gcpCall(t, fakes, GCPCAService.Host(), method, path, token, r, "application/json")
	}, cp
}

// casConfig is a config mode request for a server certificate on a new P-256 key.
func casConfig(t *testing.T, lifetime string, names ...string) map[string]any {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	spki, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	require.NoError(t, err)
	return map[string]any{
		"lifetime": lifetime,
		"config": map[string]any{
			"subjectConfig": map[string]any{
				"subject":        map[string]any{"commonName": names[0], "organization": "Example Org"},
				"subjectAltName": map[string]any{"dnsNames": names},
			},
			"publicKey": map[string]any{"format": "PEM", "key": base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: spki}))},
			"x509Config": map[string]any{"keyUsage": map[string]any{
				"baseKeyUsage":     map[string]any{"digitalSignature": true, "keyEncipherment": true},
				"extendedKeyUsage": map[string]any{"serverAuth": true},
			}},
		},
	}
}

func casJSON(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return string(raw)
}

func casCreate(certificateID, requestID string) string {
	path := casCertificates + "?certificateId=" + certificateID
	if requestID != "" {
		path += "&requestId=" + requestID
	}
	return path
}

func casLeaf(t *testing.T, out map[string]any) *x509.Certificate {
	t.Helper()
	text, _ := out["pemCertificate"].(string)
	block, _ := pem.Decode([]byte(text))
	require.NotNilf(t, block, "no certificate in %v", out)
	leaf, err := x509.ParseCertificate(block.Bytes)
	require.NoError(t, err)
	return leaf
}

func casErrorOf(out map[string]any) map[string]any {
	e, _ := out["error"].(map[string]any)
	return e
}

func TestGCPFake_CAServicePools(t *testing.T) {
	t.Run("should return the pool's tier and issuance policy", func(t *testing.T) {
		// Setup
		call, _ := newCAService(t, GCPCaPool{Tier: GCPTierEnterprise, IssuancePolicy: &GCPIssuancePolicy{
			MaximumLifetime:      "86400s",
			AllowedIssuanceModes: &GCPIssuanceModes{AllowCsrBasedIssuance: true},
		}})

		// Action
		code, out := call("GET", "/v1/"+casPool, "")

		// Assert
		require.Equal(t, http.StatusOK, code)
		require.Equal(t, map[string]any{"name": casPool, "tier": "ENTERPRISE", "issuancePolicy": map[string]any{
			"maximumLifetime":      "86400s",
			"allowedIssuanceModes": map[string]any{"allowCsrBasedIssuance": true},
		}}, out)
	})

	t.Run("should refuse to read any pool, existing or not, without privateca.caPools.get", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		cp.CAService.Seed(t, DenyGCPPermissions(GCPPermCaPoolsGet))

		// Action
		existing, out := call("GET", "/v1/"+casPool, "")
		missing, _ := call("GET", "/v1/projects/p1/locations/us-central1/caPools/other", "")

		// Assert
		require.Equal(t, http.StatusForbidden, existing)
		require.Equal(t, http.StatusForbidden, missing)
		require.Equal(t, "PERMISSION_DENIED", casErrorOf(out)["status"])
		require.Equal(t, "Read access to project p1 was denied", casErrorOf(out)["message"])
	})

	t.Run("should answer SERVICE_DISABLED when the API is off in the project", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		cp.CAService.Seed(t, DisableGCPCAServiceAPI("p1"))

		// Action
		code, out := call("GET", "/v1/"+casPool, "")

		// Assert
		require.Equal(t, http.StatusForbidden, code)
		e := casErrorOf(out)
		require.Equal(t, "PERMISSION_DENIED", e["status"])
		require.Equal(t, "SERVICE_DISABLED", e["details"].([]any)[0].(map[string]any)["reason"])
	})

	t.Run("should answer NOT_FOUND for a pool that does not exist", func(t *testing.T) {
		// Setup
		call, _ := newCAService(t, GCPCaPool{})

		// Action
		code, out := call("GET", "/v1/projects/p1/locations/us-central1/caPools/other", "")

		// Assert
		require.Equal(t, http.StatusNotFound, code)
		require.Equal(t, "NOT_FOUND", casErrorOf(out)["status"])
	})
}

func TestGCPFake_CAServiceCreate(t *testing.T) {
	t.Run("should sign the requested subject, names and lifetime under the pool's issuing CA and store it", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		requestID := uuid.NewString()

		// Action
		code, out := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "2592000s", "a.test", "b.test")))

		// Assert
		require.Equal(t, http.StatusOK, code, "answered %v", out)
		leaf := casLeaf(t, out)
		require.Equal(t, "a.test", leaf.Subject.CommonName)
		require.Equal(t, []string{"Example Org"}, leaf.Subject.Organization)
		require.Equal(t, []string{"a.test", "b.test"}, leaf.DNSNames)
		require.Equal(t, []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, leaf.ExtKeyUsage)
		require.Equal(t, 30*24*time.Hour, leaf.NotAfter.Sub(leaf.NotBefore)+time.Second)
		state := cp.CAService.State(t)
		chain := state.Pools[casPool].CACertificates
		require.Len(t, chain, 2)
		require.Equal(t, []any{chain[0], chain[1]}, out["pemCertificateChain"])
		issuing, _ := pem.Decode([]byte(chain[0]))
		ca, err := x509.ParseCertificate(issuing.Bytes)
		require.NoError(t, err)
		require.NoError(t, leaf.CheckSignatureFrom(ca))
		require.Equal(t, casCert1, out["name"])
		require.Equal(t, out["pemCertificate"], state.Certificates[casCert1].PemCertificate)
		require.Equal(t, []GCPCASCreateCall{{Parent: casPool, CertificateID: "cert-1", RequestID: requestID, Mode: "config", Lifetime: "2592000s",
			Config: state.Creates[0].Config, Status: http.StatusOK, Certificate: casCert1}}, state.Creates)
		cp.CAService.ExpectEvent[GCPCASCertificateIssued](t, func(e GCPCASCertificateIssued) bool {
			return e.Name == casCert1 && e.Serial == leaf.SerialNumber.Text(16)
		})
	})

	t.Run("should sign a CSR's subject, names and key in pemCsr mode", func(t *testing.T) {
		// Setup
		call, _ := newCAService(t, GCPCaPool{})
		csr := fakeissuer.TestCSR(t, "csr.test", "csr.test")

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, map[string]any{"lifetime": "3600s", "pemCsr": csr}))

		// Assert
		require.Equal(t, http.StatusOK, code, "answered %v", out)
		leaf := casLeaf(t, out)
		parsed, err := fakeissuer.ParseCSR(csr)
		require.NoError(t, err)
		require.Equal(t, "csr.test", leaf.Subject.CommonName)
		require.True(t, leaf.PublicKey.(*ecdsa.PublicKey).Equal(parsed.PublicKey))
	})

	t.Run("should refuse a body that sets both pemCsr and config, or neither, and sign nothing", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		both := casConfig(t, "3600s", "a.test")
		both["pemCsr"] = fakeissuer.TestCSR(t, "a.test", "a.test")

		// Action
		bothCode, bothOut := call("POST", casCreate("cert-1", ""), casJSON(t, both))
		noneCode, noneOut := call("POST", casCreate("cert-2", ""), `{"lifetime":"3600s"}`)

		// Assert
		require.Equal(t, http.StatusBadRequest, bothCode)
		require.Equal(t, "INVALID_ARGUMENT", casErrorOf(bothOut)["status"])
		require.Equal(t, http.StatusBadRequest, noneCode)
		require.Equal(t, "INVALID_ARGUMENT", casErrorOf(noneOut)["status"])
		state := cp.CAService.State(t)
		require.Empty(t, state.Certificates)
		require.Equal(t, []string{"both", "none"}, []string{state.Creates[0].Mode, state.Creates[1].Mode})
	})

	t.Run("should refuse an Enterprise certificate without a certificateId Google accepts", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})

		// Action
		missing, _ := call("POST", casCertificates, casJSON(t, casConfig(t, "3600s", "a.test")))
		invalid, _ := call("POST", casCreate("not.valid", ""), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusBadRequest, missing)
		require.Equal(t, http.StatusBadRequest, invalid)
		require.Empty(t, cp.CAService.State(t).Certificates)
	})

	t.Run("should refuse a certificateId another pool in the location already used", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		other := GCPCaPoolName("p1", "us-central1", "pool2")
		cp.CAService.Seed(t, SeedGCPCaPool(GCPCaPool{Name: other}))
		code, _ := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))
		require.Equal(t, http.StatusOK, code)

		// Action
		code, out := call("POST", "/v1/"+other+"/certificates?certificateId=cert-1", casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusConflict, code)
		require.Equal(t, "ALREADY_EXISTS", casErrorOf(out)["status"])
		require.Len(t, cp.CAService.State(t).Certificates, 1)
	})

	t.Run("should answer a repeated requestId with the first certificate without signing another", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		requestID := uuid.NewString()
		_, first := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Action
		code, again := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusOK, code)
		require.Equal(t, first["pemCertificate"], again["pemCertificate"])
		state := cp.CAService.State(t)
		require.Len(t, state.Certificates, 1)
		require.True(t, state.Creates[1].Replayed)
	})

	t.Run("should sign a second certificate for a requestId a DevOps pool already answered", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{Tier: GCPTierDevOps})
		requestID := uuid.NewString()
		_, first := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Action
		code, again := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusOK, code)
		require.NotEqual(t, first["pemCertificate"], again["pemCertificate"])
		require.False(t, cp.CAService.State(t).Creates[1].Replayed)
	})

	t.Run("should shorten a lifetime past the pool's maximum to the maximum", func(t *testing.T) {
		// Setup
		call, _ := newCAService(t, GCPCaPool{IssuancePolicy: &GCPIssuancePolicy{MaximumLifetime: "86400s"}})

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "2592000s", "a.test")))

		// Assert
		require.Equal(t, http.StatusOK, code)
		leaf := casLeaf(t, out)
		require.Equal(t, 24*time.Hour, leaf.NotAfter.Sub(leaf.NotBefore)+time.Second)
		require.Equal(t, "86400s", out["certificateDescription"].(map[string]any)["subjectDescription"].(map[string]any)["lifetime"])
	})

	t.Run("should refuse config mode when the pool allows only CSRs", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{IssuancePolicy: &GCPIssuancePolicy{AllowedIssuanceModes: &GCPIssuanceModes{AllowCsrBasedIssuance: true}}})

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusBadRequest, code)
		require.Equal(t, "FAILED_PRECONDITION", casErrorOf(out)["status"])
		require.Empty(t, cp.CAService.State(t).Certificates)
	})

	t.Run("should refuse with FAILED_PRECONDITION when the pool has no enabled CA", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{CAState: "DISABLED"})

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusBadRequest, code)
		require.Equal(t, "FAILED_PRECONDITION", casErrorOf(out)["status"])
		require.Empty(t, cp.CAService.State(t).Certificates)
	})

	t.Run("should discard the subject and names a pool does not pass through", func(t *testing.T) {
		// Setup
		call, _ := newCAService(t, GCPCaPool{IssuancePolicy: &GCPIssuancePolicy{IdentityConstraints: &GCPIdentityConstraints{AllowSubjectAltNamesPassthrough: true}}})

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusOK, code)
		leaf := casLeaf(t, out)
		require.Equal(t, pkix.Name{}.String(), leaf.Subject.String())
		require.Equal(t, []string{"a.test"}, leaf.DNSNames)
	})

	t.Run("should refuse a field Google does not know", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		body := casConfig(t, "3600s", "a.test")
		cfg := body["config"].(map[string]any)["subjectConfig"].(map[string]any)
		cfg["subjectAltNames"] = cfg["subjectAltName"]
		delete(cfg, "subjectAltName")

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, body))

		// Assert
		require.Equal(t, http.StatusBadRequest, code)
		require.Equal(t, "INVALID_ARGUMENT", casErrorOf(out)["status"])
		require.Empty(t, cp.CAService.State(t).Certificates)
	})

	t.Run("should keep a DevOps certificate or a validateOnly one out of storage", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{Tier: GCPTierDevOps})
		enterprise := GCPCaPoolName("p1", "us-central1", "pool2")
		cp.CAService.Seed(t, SeedGCPCaPool(GCPCaPool{Name: enterprise}))

		// Action
		devops, devopsOut := call("POST", casCertificates, casJSON(t, casConfig(t, "3600s", "a.test")))
		dry, dryOut := call("POST", "/v1/"+enterprise+"/certificates?certificateId=cert-1&validateOnly=true", casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusOK, devops)
		require.NotEmpty(t, devopsOut["pemCertificate"])
		require.Equal(t, http.StatusOK, dry)
		require.Nil(t, dryOut["pemCertificate"])
		require.Empty(t, cp.CAService.State(t).Certificates)
	})

	t.Run("should ignore a DevOps certificateId and answer a read or revoke of the certificate NOT_FOUND", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{Tier: GCPTierDevOps})

		// Action
		first, firstOut := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))
		second, secondOut := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))
		name, _ := firstOut["name"].(string)
		read, readOut := call("GET", "/v1/"+name, "")
		revoked, revokedOut := call("POST", "/v1/"+name+":revoke", `{"reason":"KEY_COMPROMISE"}`)

		// Assert
		require.Equal(t, http.StatusOK, first)
		require.Equal(t, http.StatusOK, second)
		require.NotEqual(t, firstOut["name"], secondOut["name"])
		require.NotEqual(t, casCert1, name)
		require.Equal(t, http.StatusNotFound, read)
		require.Equal(t, "NOT_FOUND", casErrorOf(readOut)["status"])
		require.Equal(t, http.StatusNotFound, revoked)
		require.Equal(t, "NOT_FOUND", casErrorOf(revokedOut)["status"])
		state := cp.CAService.State(t)
		require.Empty(t, state.Certificates)
		require.Equal(t, []GCPCASRevokeCall{{Certificate: name, Reason: "KEY_COMPROMISE", Status: http.StatusNotFound}}, state.Revokes)
	})

	t.Run("should answer the next creates with the injected status and record their ids", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		cp.CAService.Seed(t, FailGCPCertificateCreates(GCPCASFailure{Count: 1, Code: http.StatusServiceUnavailable}))
		requestID := uuid.NewString()

		// Action
		failed, out := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))
		retried, _ := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusServiceUnavailable, failed)
		require.Equal(t, "UNAVAILABLE", casErrorOf(out)["status"])
		require.Equal(t, http.StatusOK, retried)
		state := cp.CAService.State(t)
		require.Len(t, state.Certificates, 1)
		require.Equal(t, []int{http.StatusServiceUnavailable, http.StatusOK}, []int{state.Creates[0].Status, state.Creates[1].Status})
		require.Equal(t, state.Creates[0].RequestID, state.Creates[1].RequestID)
		require.Nil(t, state.FailCreates)
	})

	t.Run("should sign before failing an AfterIssue failure, so a retry with the same requestId gets that certificate", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		cp.CAService.Seed(t, FailGCPCertificateCreates(GCPCASFailure{Count: 1, Code: http.StatusServiceUnavailable, AfterIssue: true}))
		requestID := uuid.NewString()

		// Action
		lost, _ := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))
		retried, out := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))
		freshID, _ := call("POST", casCreate("cert-1", uuid.NewString()), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusServiceUnavailable, lost)
		require.Equal(t, http.StatusOK, retried)
		require.Equal(t, http.StatusConflict, freshID)
		state := cp.CAService.State(t)
		require.Len(t, state.Certificates, 1)
		require.Equal(t, out["pemCertificate"], state.Certificates[casCert1].PemCertificate)
	})

	t.Run("should refuse a requestId that is not a UUID", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})

		// Action
		code, out := call("POST", casCreate("cert-1", "retry-1"), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusBadRequest, code)
		require.Equal(t, "INVALID_ARGUMENT", casErrorOf(out)["status"])
		require.Empty(t, cp.CAService.State(t).Certificates)
	})
}

func TestGCPFake_CAServiceRevoke(t *testing.T) {
	issue := func(t *testing.T, call casCaller) string {
		t.Helper()
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))
		require.Equal(t, http.StatusOK, code)
		return out["name"].(string)
	}

	t.Run("should record the reason on the certificate", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		name := issue(t, call)

		// Action
		code, out := call("POST", "/v1/"+name+":revoke", `{"reason":"KEY_COMPROMISE","requestId":"`+uuid.NewString()+`"}`)

		// Assert
		require.Equal(t, http.StatusOK, code)
		require.Equal(t, "KEY_COMPROMISE", out["revocationDetails"].(map[string]any)["revocationState"])
		require.Equal(t, "KEY_COMPROMISE", cp.CAService.State(t).Certificates[name].RevocationDetails.RevocationState)
		cp.CAService.ExpectEvent[GCPCASCertificateRevoked](t, func(e GCPCASCertificateRevoked) bool {
			return e.Name == name && e.Reason == "KEY_COMPROMISE"
		})
	})

	t.Run("should refuse a second revocation, unless configured to answer it with the certificate", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		name := issue(t, call)
		call("POST", "/v1/"+name+":revoke", `{"reason":"KEY_COMPROMISE"}`)

		// Action
		refused, out := call("POST", "/v1/"+name+":revoke", `{"reason":"SUPERSEDED"}`)
		cp.CAService.Seed(t, RevokeRevokedGCPCertificateSucceeds())
		answered, again := call("POST", "/v1/"+name+":revoke", `{"reason":"SUPERSEDED"}`)

		// Assert
		require.Equal(t, http.StatusBadRequest, refused)
		require.Equal(t, "FAILED_PRECONDITION", casErrorOf(out)["status"])
		require.Equal(t, http.StatusOK, answered)
		require.Equal(t, "KEY_COMPROMISE", again["revocationDetails"].(map[string]any)["revocationState"])
	})

	t.Run("should leave the certificate unrevoked when privateca.certificates.update is denied", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		name := issue(t, call)
		cp.CAService.Seed(t, DenyGCPPermissions(GCPPermCertificatesUpdate))

		// Action
		code, out := call("POST", "/v1/"+name+":revoke", `{"reason":"KEY_COMPROMISE"}`)

		// Assert
		require.Equal(t, http.StatusForbidden, code)
		require.Equal(t, "PERMISSION_DENIED", casErrorOf(out)["status"])
		state := cp.CAService.State(t)
		require.Nil(t, state.Certificates[name].RevocationDetails)
		require.Equal(t, []GCPCASRevokeCall{{Certificate: name, Reason: "KEY_COMPROMISE", Status: http.StatusForbidden}}, state.Revokes)
	})

	t.Run("should refuse a reason Google does not define", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		name := issue(t, call)

		// Action
		code, _ := call("POST", "/v1/"+name+":revoke", `{"reason":"CA_COMPROMISE"}`)

		// Assert
		require.Equal(t, http.StatusBadRequest, code)
		require.Nil(t, cp.CAService.State(t).Certificates[name].RevocationDetails)
	})

	t.Run("should answer NOT_FOUND for a certificate it never stored", func(t *testing.T) {
		// Setup
		call, _ := newCAService(t, GCPCaPool{})

		// Action
		code, _ := call("POST", casCertificates+"/missing:revoke", `{"reason":"KEY_COMPROMISE"}`)

		// Assert
		require.Equal(t, http.StatusNotFound, code)
	})
}

// TestGCPFake_CAServiceAsGoogleAnswers pins what a run against the real service showed
// the fake had wrong.
func TestGCPFake_CAServiceAsGoogleAnswers(t *testing.T) {
	t.Run("should name an issued certificate with the project's number and read it back by either form", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))
		byID, _ := call("GET", casCertificates+"/cert-1", "")
		byNumber, _ := call("GET", "/v1/"+casCert1, "")

		// Assert
		require.Equal(t, http.StatusOK, code)
		require.Equal(t, "projects/"+GCPProjectNumber("p1")+"/locations/us-central1/caPools/pool1/certificates/cert-1", out["name"])
		require.NotEqual(t, "p1", GCPProjectNumber("p1"))
		require.Equal(t, http.StatusOK, byID)
		require.Equal(t, http.StatusOK, byNumber)
		require.Contains(t, cp.CAService.State(t).Certificates, casCert1)
	})

	t.Run("should name the certificate by number when update is denied on it", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		_, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))
		cp.CAService.Seed(t, DenyGCPPermissions(GCPPermCertificatesUpdate))

		// Action
		code, refused := call("POST", "/v1/"+out["name"].(string)+":revoke", `{"reason":"KEY_COMPROMISE"}`)

		// Assert
		require.Equal(t, http.StatusForbidden, code)
		require.Equal(t, "Permission 'privateca.certificates.update' denied on '"+casCert1+"'", casErrorOf(refused)["message"])
	})

	t.Run("should refuse a common name over 64 characters with Google's message and sign one of 64", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		long, limit := strings.Repeat("a", 62)+".io", strings.Repeat("a", 61)+".io"

		// Action
		refused, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", long)))
		signed, _ := call("POST", casCreate("cert-2", ""), casJSON(t, casConfig(t, "3600s", limit)))

		// Assert
		require.Len(t, long, 65)
		require.Equal(t, http.StatusBadRequest, refused)
		require.Equal(t, "INVALID_ARGUMENT", casErrorOf(out)["status"])
		require.Equal(t, "The CreateCertificateRequest proto is invalid:\n  * certificate.config.subject_config.subject.common_name: Field `common_name` exceeds maximum length of `64` specified in RFC 5280", casErrorOf(out)["message"])
		require.Equal(t, http.StatusOK, signed)
		require.Len(t, cp.CAService.State(t).Certificates, 1)
	})

	t.Run("should refuse a location Google does not run in, and a project the account cannot reach", func(t *testing.T) {
		// Setup
		call, _ := newCAService(t, GCPCaPool{})

		// Action
		location, locOut := call("GET", "/v1/projects/p1/locations/us-nowhere9/caPools/pool1", "")
		project, projOut := call("GET", "/v1/projects/not-a-real-project-123456/locations/us-central1/caPools/pool1", "")
		noPool, _ := call("GET", "/v1/projects/p1/locations/europe-west1/caPools/pool1", "")

		// Assert
		require.Equal(t, http.StatusForbidden, location)
		require.Equal(t, "Location us-nowhere9 is not found or access is unauthorized", casErrorOf(locOut)["message"])
		require.Equal(t, http.StatusForbidden, project)
		require.Equal(t, "Permission denied on resource project not-a-real-project-123456", casErrorOf(projOut)["message"])
		require.Equal(t, http.StatusNotFound, noPool)
	})

	t.Run("should end a lifetime past the CA's on the CA's last second", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{RootOnly: true})

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "319680000s", "a.test")))

		// Assert
		require.Equal(t, http.StatusOK, code)
		chain := cp.CAService.State(t).Pools[casPool].CACertificates
		block, _ := pem.Decode([]byte(chain[0]))
		ca, err := x509.ParseCertificate(block.Bytes)
		require.NoError(t, err)
		require.Equal(t, ca.NotAfter, casLeaf(t, out).NotAfter)
	})

	t.Run("should name the CA's certificate on every leaf and a CRL only on an Enterprise pool's", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		cp.CAService.Seed(t, SeedGCPCaPool(GCPCaPool{Name: "projects/p1/locations/us-central1/caPools/dev", Tier: GCPTierDevOps}))

		// Action
		_, ent := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))
		_, dev := call("POST", "/v1/projects/p1/locations/us-central1/caPools/dev/certificates", casJSON(t, casConfig(t, "3600s", "b.test")))

		// Assert
		entLeaf, devLeaf := casLeaf(t, ent), casLeaf(t, dev)
		require.Len(t, entLeaf.IssuingCertificateURL, 1)
		require.True(t, strings.HasSuffix(entLeaf.IssuingCertificateURL[0], ".storage.googleapis.com/"+strings.Split(entLeaf.IssuingCertificateURL[0], "/")[3]+"/ca.crt"))
		require.Len(t, entLeaf.CRLDistributionPoints, 1)
		require.True(t, strings.HasSuffix(entLeaf.CRLDistributionPoints[0], "/crl.crl"))
		require.Len(t, devLeaf.IssuingCertificateURL, 1)
		require.Empty(t, devLeaf.CRLDistributionPoints)
	})

	t.Run("should issue straight from a root-only pool's root, a chain of one", func(t *testing.T) {
		// Setup
		call, _ := newCAService(t, GCPCaPool{RootOnly: true})

		// Action
		code, out := call("POST", casCreate("cert-1", ""), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusOK, code)
		chain, _ := out["pemCertificateChain"].([]any)
		require.Len(t, chain, 1)
		block, _ := pem.Decode([]byte(chain[0].(string)))
		root, err := x509.ParseCertificate(block.Bytes)
		require.NoError(t, err)
		require.NoError(t, casLeaf(t, out).CheckSignatureFrom(root))
		require.NoError(t, root.CheckSignatureFrom(root))
	})

	t.Run("should answer a requestId repeated after the window as a new request", func(t *testing.T) {
		// Setup
		call, cp := newCAService(t, GCPCaPool{})
		cp.CAService.Seed(t, FailGCPCertificateCreates(GCPCASFailure{Count: 1, Code: http.StatusServiceUnavailable, AfterIssue: true}), ExpireGCPRequestIDs())
		requestID := uuid.NewString()

		// Action
		lost, _ := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))
		retried, out := call("POST", casCreate("cert-1", requestID), casJSON(t, casConfig(t, "3600s", "a.test")))

		// Assert
		require.Equal(t, http.StatusServiceUnavailable, lost)
		require.Equal(t, http.StatusConflict, retried)
		require.Equal(t, "ALREADY_EXISTS", casErrorOf(out)["status"])
		require.Len(t, cp.CAService.State(t).Certificates, 1)
	})
}

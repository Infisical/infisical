package est_test

import (
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestEstCaCerts_Get(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should return the issuing CA and its chain as PKCS#7 without authentication", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))

		// Action
		res, err := p.client.GetEstApplicationCaCertsWithResponse(t.Context(), p.App.ID, p.Profile.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "cacerts: %s", apierr.Body(res.Body))
		certs := certsOf(t, res.Body)
		require.Len(t, certs, 2)
		require.Equal(t, pki.CACertificate(t, tn.Admin, p.CA.ID).Raw, certs[0].Raw, "the first certificate is not the profile's issuing CA")
		require.Equal(t, pki.CACertificate(t, tn.Admin, p.Root.ID).Raw, certs[1].Raw, "the second certificate is not the profile's root CA")
		require.NoError(t, certs[0].CheckSignatureFrom(certs[1]))
		require.NoError(t, certs[1].CheckSignatureFrom(certs[1]))
	})
}

func TestEstEnrollment_SimpleEnroll(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should issue a leaf for the CSR's key and name that chains to the issuing CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"

		// Action
		res := p.enroll(t, newCSR(t, key, name), enrollOpts{})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "enrolling: %s", apierr.Body(res.Body))
		require.Contains(t, res.HTTPResponse.Header.Get("Content-Type"), "application/pkcs7-mime")
		leaf := certsOf(t, res.Body)[0]
		require.Equal(t, name, leaf.Subject.CommonName)
		require.True(t, key.PublicKey.Equal(leaf.PublicKey))
		cacerts, err := p.client.GetEstApplicationCaCertsWithResponse(t.Context(), p.App.ID, p.Profile.ID)
		require.NoError(t, err)
		require.NoError(t, leaf.CheckSignatureFrom(certsOf(t, cacerts.Body)[0]))
	})

	t.Run("should issue a leaf for an ECDSA P-256 CSR from an ECDSA P-256 CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEcdsaEstProfile(t, tn)
		key, name := newEcdsaKey(t), id.Short()+".est.test"

		// Action
		res := p.enroll(t, newCSR(t, key, name), enrollOpts{})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "enrolling: %s", apierr.Body(res.Body))
		leaf := certsOf(t, res.Body)[0]
		require.Equal(t, name, leaf.Subject.CommonName)
		require.True(t, key.PublicKey.Equal(leaf.PublicKey))
		require.Equal(t, x509.ECDSAWithSHA256, leaf.SignatureAlgorithm)
	})

	t.Run("should accept a base64 CSR broken across lines", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"
		b64 := base64.StdEncoding.EncodeToString(newCSR(t, key, name))
		var body strings.Builder
		for len(b64) > 64 {
			body.WriteString(b64[:64] + "\n")
			b64 = b64[64:]
		}
		body.WriteString(b64 + "\n")

		// Action
		res := p.enrollBody(t, "application/pkcs10", body.String(), enrollOpts{})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "enrolling: %s", apierr.Body(res.Body))
		leaf := certsOf(t, res.Body)[0]
		require.Equal(t, name, leaf.Subject.CommonName)
		require.True(t, key.PublicKey.Equal(leaf.PublicKey))
	})

	t.Run("should refuse a CSR sent as another media type with 415 and issue nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))

		// Action
		res := p.enrollBody(t, "text/plain", csrPEM(newCSR(t, newKey(t), id.Short()+".est.test")), enrollOpts{})

		// Assert
		require.Equal(t, http.StatusUnsupportedMediaType, res.StatusCode())
		require.Equal(t, "Content-Type must be application/pkcs10", string(res.Body))
		require.Zero(t, pki.Requests(t, p.Project, p.Profile))
	})

	t.Run("should refuse a wrong passphrase with 401 and issue nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))

		// Action
		res := p.enroll(t, newCSR(t, newKey(t), id.Short()+".est.test"), enrollOpts{passphrase: "not-the-passphrase"})

		// Assert
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		require.Equal(t, "Invalid credentials", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, p.Project, p.Profile))
	})

	t.Run("should refuse once EST enrollment is cleared", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		clear, err := tn.Admin.API.ClearPkiApplicationEstEnrollmentWithResponse(t.Context(), p.App.ID, p.Profile.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, clear.StatusCode(), "clearing EST: %s", apierr.Body(clear.Body))

		// Action
		res := p.enroll(t, newCSR(t, newKey(t), id.Short()+".est.test"), enrollOpts{})

		// Assert
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, "EST configuration not found for this Application/Profile pair.", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, p.Project, p.Profile))
	})

	t.Run("should issue a leaf for the CSR's key when the client certificate chains to the bootstrap CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		trusted, trustedKey := selfSignedCA(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{CaChain: new(certPEM(trusted)), DisableBootstrapCaValidation: new(false)}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"
		bootstrap := leafFrom(t, trusted, trustedKey, newKey(t), name)

		// Action
		res := p.enroll(t, newCSR(t, key, name), enrollOpts{clientCert: bootstrap})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "enrolling: %s", apierr.Body(res.Body))
		leaf := certsOf(t, res.Body)[0]
		require.Equal(t, name, leaf.Subject.CommonName)
		require.True(t, key.PublicKey.Equal(leaf.PublicKey))
		require.NoError(t, leaf.CheckSignatureFrom(pki.CACertificate(t, tn.Admin, p.CA.ID)))
	})

	t.Run("should accept a bootstrap certificate forwarded in RFC 9440 form and refuse one from another CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		trusted, trustedKey := selfSignedCA(t)
		other, otherKey := selfSignedCA(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{CaChain: new(certPEM(trusted)), DisableBootstrapCaValidation: new(false)}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"

		// Action
		refused := p.enroll(t, newCSR(t, key, name), enrollOpts{clientCert: leafFrom(t, other, otherKey, newKey(t), name), rfc9440: true})
		requestsAfterRefusal := pki.Requests(t, p.Project, p.Profile)
		res := p.enroll(t, newCSR(t, key, name), enrollOpts{clientCert: leafFrom(t, trusted, trustedKey, newKey(t), name), rfc9440: true})

		// Assert
		require.Equal(t, http.StatusBadRequest, refused.StatusCode())
		require.Equal(t, "Invalid certificate chain", apierr.Message(refused.Body))
		require.Zero(t, requestsAfterRefusal)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "enrolling: %s", apierr.Body(res.Body))
		require.Equal(t, name, certsOf(t, res.Body)[0].Subject.CommonName)
	})

	t.Run("should refuse a client certificate outside the bootstrap CA chain when validation is on", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		trusted, _ := selfSignedCA(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{CaChain: new(certPEM(trusted)), DisableBootstrapCaValidation: new(false)}, pki.AllowAll(t))
		other, otherKey := selfSignedCA(t)
		key, name := newKey(t), id.Short()+".est.test"
		bootstrap := leafFrom(t, other, otherKey, key, name)

		// Action
		res := p.enroll(t, newCSR(t, key, name), enrollOpts{clientCert: bootstrap})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Invalid certificate chain", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, p.Project, p.Profile))
	})

	t.Run("should refuse a CSR with a SAN the profile's policy does not allow and issue nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := pki.AllowAll(t)
		(*policy.Sans)[0].Allowed = &[]string{"*.allowed.test"}
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, policy)

		// Action
		res := p.enroll(t, newCSR(t, newKey(t), "x.denied.test"), enrollOpts{})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Certificate request does not meet the certificate policy: dns_name SAN value 'x.denied.test' does not match allowed patterns: '*.allowed.test'.", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, p.Project, p.Profile))
	})

	t.Run("should refuse a profile issuing from Google Cloud CA Service and ask Google for nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca := pki.NewGcpCasCA(t, proj, oauth.GCPCaPool{})
		policy := pki.NewPolicy(t, proj, pki.AllowAll(t))
		profile := pki.NewProfile(t, proj, ca.CA, policy)
		g := &pki.ApplicationGraph{Project: proj, CA: ca.CA, Policy: policy, Profile: profile, App: pki.NewApplication(t, proj, profile)}
		p := enableEst(t, tn, g, api.SetPkiApplicationEstEnrollmentJSONRequestBody{})
		calls := len(ca.GCP.CAService.Calls(t))

		// Action
		res := p.enroll(t, newCSR(t, newKey(t), id.Short()+".est.test"), enrollOpts{})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Only internal CAs support CSR signing", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, p.Project, p.Profile))
		require.Len(t, ca.GCP.CAService.Calls(t), calls)
	})
}

func TestEstEnrollment_SimpleReenroll(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should issue a new certificate for the same subject when presented the issued one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"
		issued := p.mustEnroll(t, key, name)

		// Action
		res := p.reenroll(t, newCSR(t, key, name), enrollOpts{clientCert: issued})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "re-enrolling: %s", apierr.Body(res.Body))
		renewed := certsOf(t, res.Body)[0]
		require.Equal(t, issued.Subject.String(), renewed.Subject.String())
		require.NotEqual(t, issued.SerialNumber, renewed.SerialNumber)
	})

	t.Run("should re-enroll with an issued certificate forwarded in RFC 9440 form", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"
		issued := p.mustEnroll(t, key, name)

		// Action
		res := p.reenroll(t, newCSR(t, key, name), enrollOpts{clientCert: issued, rfc9440: true})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "re-enrolling: %s", apierr.Body(res.Body))
		renewed := certsOf(t, res.Body)[0]
		require.Equal(t, issued.Subject.String(), renewed.Subject.String())
		require.NotEqual(t, issued.SerialNumber, renewed.SerialNumber)
	})

	t.Run("should re-enroll an ECDSA P-256 key issued by an ECDSA P-256 CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEcdsaEstProfile(t, tn)
		key, name := newEcdsaKey(t), id.Short()+".est.test"
		issued := p.mustEnroll(t, key, name)

		// Action
		res := p.reenroll(t, newCSR(t, key, name), enrollOpts{clientCert: issued})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "re-enrolling: %s", apierr.Body(res.Body))
		renewed := certsOf(t, res.Body)[0]
		require.Equal(t, issued.Subject.String(), renewed.Subject.String())
		require.NotEqual(t, issued.SerialNumber, renewed.SerialNumber)
		require.True(t, key.PublicKey.Equal(renewed.PublicKey))
	})

	t.Run("should refuse a client certificate another CA issued and issue nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		ca, caKey := selfSignedCA(t)
		key, name := newKey(t), id.Short()+".est.test"
		foreign := leafFrom(t, ca, caKey, key, name)

		// Action
		res := p.reenroll(t, newCSR(t, key, name), enrollOpts{clientCert: foreign})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Invalid client certificate: unable to build a valid certificate chain", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, p.Project, p.Profile))
	})
	t.Run("should refuse a revoked client certificate with 401 and issue nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"
		issued := p.mustEnroll(t, key, name)
		pki.Revoke(t, tn.Admin, pki.Certificate{ID: enrolledCertificateID(t, p)}, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)
		before := pki.Requests(t, p.Project, p.Profile)

		// Action
		res := p.reenroll(t, newCSR(t, key, name), enrollOpts{clientCert: issued})

		// Assert
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		require.Equal(t, "Client certificate has been revoked", apierr.Message(res.Body))
		require.Equal(t, before, pki.Requests(t, p.Project, p.Profile))
	})

	t.Run("should refuse a CSR for another subject than the client certificate with 400 and issue nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"
		issued := p.mustEnroll(t, key, name)
		before := pki.Requests(t, p.Project, p.Profile)
		csr, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
			Subject:  pkix.Name{CommonName: "other-" + name},
			DNSNames: issued.DNSNames,
		}, key)
		require.NoError(t, err)

		// Action
		res := p.reenroll(t, csr, enrollOpts{clientCert: issued})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Subject mismatch", apierr.Message(res.Body))
		require.Equal(t, before, pki.Requests(t, p.Project, p.Profile))
	})

	t.Run("should refuse a deleted client certificate with 401 and issue nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"
		issued := p.mustEnroll(t, key, name)
		del, err := tn.Admin.API.DeleteCertificateWithResponse(t.Context(), enrolledCertificateID(t, p))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, del.StatusCode(), "deleting: %s", apierr.Body(del.Body))
		before := pki.Requests(t, p.Project, p.Profile)

		// Action
		res := p.reenroll(t, newCSR(t, key, name), enrollOpts{clientCert: issued})

		// Assert
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		require.Equal(t, "Client certificate with serial number '"+hex.EncodeToString(issued.SerialNumber.Bytes())+"' was deleted and can no longer be re-enrolled. Enroll a new certificate instead.", apierr.Message(res.Body))
		require.Equal(t, before, pki.Requests(t, p.Project, p.Profile))
	})
}

// enrolledCertificateID is the ID of the certificate the profile's only request issued.
func enrolledCertificateID(t *testing.T, p estProfile) uuid.UUID {
	t.Helper()
	requests := pki.ProfileRequests(t, p.Project, p.Profile).JSON200.CertificateRequests
	require.Len(t, requests, 1)
	require.NotNil(t, requests[0].Certificate, "the enrollment issued no certificate")
	certID, err := uuid.Parse(requests[0].Certificate.Id)
	require.NoError(t, err)
	return certID
}

package externalca_test

import (
	"net/http"
	"net/url"
	"path"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/acmeca"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/acme"
)

// revokeCertPath is the upstream CA's revokeCert path, which carries the CA's scope.
func revokeCertPath(t *testing.T, up *acmeca.ControlPlane) string {
	t.Helper()
	u, err := url.Parse(up.DirectoryURL())
	require.NoError(t, err)
	return path.Join(path.Dir(u.Path), "revoke-cert")
}

func TestAcmeCA_Lifecycle(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should renew through a new order at the upstream CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		certID, _ := o.issue(t, pki.ServerCertificate(id.Short()+".order.test"))

		// Action
		got := o.Settled(t, o.renew(t, certID, map[string]any{}))

		// Assert
		require.Equalf(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		issued := up.State(t).Issued
		require.Len(t, issued, 2)
		require.NotEqual(t, issued[0].OrderID, issued[1].OrderID)
		require.Equal(t, pki.ParseLeaf(t, issued[1].PEM).Raw, pki.ParseLeaf(t, *got.JSON200.Certificate).Raw)
	})

	t.Run("should revoke the certificate at the upstream CA when it is revoked in Infisical", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		certID, _ := o.issue(t, pki.ServerCertificate(id.Short()+".order.test"))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "revoked", o.certificateStatus(t, certID))
		revoked := up.State(t).Issued[0]
		require.NotNil(t, revoked.RevokedAt, "the upstream CA should hold the certificate revoked")
		require.Equal(t, int(acme.CRLReasonKeyCompromise), revoked.Reason)
	})

	t.Run("should refuse the revocation naming the upstream CA's reason when the upstream CA refuses", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		certID, _ := o.issue(t, pki.ServerCertificate(id.Short()+".order.test"))
		up.Fail(t, http.MethodPost, revokeCertPath(t, up), http.StatusForbidden,
			fakenet.Body(`{"type":"urn:ietf:params:acme:error:unauthorized","detail":"the certificate was not issued to this account","status":403}`))
		cert := pki.ReadCertificate(t, tn.Admin, certID).JSON200.Certificate

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "ACME CA '"+*cert.CaName+"' could not revoke certificate with serial number '"+cert.SerialNumber+"' at its ACME server: the certificate was not issued to this account", apierr.Message(res.Body))
		require.Equal(t, "active", o.certificateStatus(t, certID))
	})

	t.Run("should refuse the revocation without the upstream body when the upstream CA refuses without an ACME problem", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		certID, _ := o.issue(t, pki.ServerCertificate(id.Short()+".order.test"))
		up.Fail(t, http.MethodPost, revokeCertPath(t, up), http.StatusBadRequest,
			fakenet.Body(`{"internalTrace":"revoker-7 rejected request"}`))
		cert := pki.ReadCertificate(t, tn.Admin, certID).JSON200.Certificate

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "ACME CA '"+*cert.CaName+"' could not revoke certificate with serial number '"+cert.SerialNumber+"' at its ACME server. The server refused it without giving a reason.", apierr.Message(res.Body))
		require.Equal(t, "active", o.certificateStatus(t, certID))
	})

	t.Run("should leave the certificate active when the upstream CA can't confirm the revocation", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		certID, _ := o.issue(t, pki.ServerCertificate(id.Short()+".order.test"))
		up.Fail(t, http.MethodPost, revokeCertPath(t, up), http.StatusServiceUnavailable)
		cert := pki.ReadCertificate(t, tn.Admin, certID).JSON200.Certificate

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusGatewayTimeout, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "ACME CA '"+*cert.CaName+"' couldn't confirm that its ACME server revoked certificate with serial number '"+cert.SerialNumber+"': the server didn't answer in time or returned a server error. Infisical hasn't marked the certificate as revoked. Try again; if the server did revoke it, the retry records that.", apierr.Message(res.Body))
		require.Equal(t, "active", o.certificateStatus(t, certID))
	})

	t.Run("should revoke the certificate when the upstream CA is busy once", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "A revocation is retried in place within its deadline, so one busy answer from the CA doesn't leave a certificate the user asked to revoke active.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		certID, _ := o.issue(t, pki.ServerCertificate(id.Short()+".order.test"))
		up.Fail(t, http.MethodPost, revokeCertPath(t, up), http.StatusServiceUnavailable, fakenet.Times(1))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "revoked", o.certificateStatus(t, certID))
	})

	t.Run("should revoke the certificate in Infisical when the upstream CA already revoked it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		certID, _ := o.issue(t, pki.ServerCertificate(id.Short()+".order.test"))
		up.Fail(t, http.MethodPost, revokeCertPath(t, up), http.StatusBadRequest,
			fakenet.Body(`{"type":"urn:ietf:params:acme:error:alreadyRevoked","detail":"certificate is already revoked","status":400}`))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "revoked", o.certificateStatus(t, certID))
	})
}

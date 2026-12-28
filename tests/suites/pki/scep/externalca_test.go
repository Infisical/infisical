package scep_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/smallstep/scep"
	"github.com/stretchr/testify/require"
)

func TestScepEnrollment_ExternalCA(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should deliver a Google Cloud CA Service certificate for the CSR's key when the device polls", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `An external CA issues in the background, so the device's first request is answered
			PENDING and it collects the certificate by polling.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca := pki.NewGcpCasCA(t, proj, oauth.GCPCaPool{})
		profile := pki.NewProfile(t, proj, ca.CA, pki.NewPolicy(t, proj, pki.AllowAll(t)))
		app := pki.NewApplication(t, proj, profile)
		pki.EnableSCEP(t, app, profile, staticChallenge("testpassword123"))
		issuing := pki.ParseLeaf(t, ca.GCP.CAService.State(t).Pools[ca.Pool].CACertificates[0])
		p := scepProfile{api: tn.Anonymous(t), project: proj, app: app, profile: profile, ca: issuing}
		signer := newDevice(t, "gcp-device.example.com")
		req := p.pkcsReq(t, signer, "gcp-device.example.com", "testpassword123")
		first := readCertRep(t, p.post(t, req.msg.Raw), req, signer)
		require.Equalf(t, scep.PENDING, first.status, "the enrollment was not queued: %s", first.failInfo)
		requests := pki.ProfileRequests(t, proj, profile).JSON200.CertificateRequests
		require.Len(t, requests, 1)
		issued := pki.WaitRequest(t, tn.Admin, requests[0].Id, []api.GetCertificateRequest200JSONResponseBodyStatus{api.GetCertificateRequest200JSONResponseBodyStatusIssued}, wait.Timeout(2*time.Minute))
		require.NotNil(t, issued.JSON200.Certificate)

		// Action
		got := p.poll(t, req, signer)

		// Assert
		require.Equalf(t, scep.SUCCESS, got.status, "polling failed: %s", got.failInfo)
		require.True(t, req.key.PublicKey.Equal(got.cert.PublicKey), "the certificate is not for the CSR's key")
		require.NoError(t, got.cert.CheckSignatureFrom(issuing))
		require.Equal(t, pki.ParseLeaf(t, *issued.JSON200.Certificate).Raw, got.cert.Raw)
		state := ca.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		require.Equal(t, http.StatusOK, state.Creates[0].Status)
		require.Equal(t, "gcp-device.example.com", state.Creates[0].Config.SubjectConfig.Subject.CommonName)
		require.Equal(t, pki.ParseLeaf(t, state.Certificates[state.Creates[0].Certificate].PemCertificate).Raw, got.cert.Raw)
	})
}

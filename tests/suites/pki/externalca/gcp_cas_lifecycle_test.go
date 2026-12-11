package externalca_test

import (
	"crypto/x509"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

// issuingCA is the pool's issuing CA certificate, the first of the chain Google returns.
func (r gcpCasRig) issuingCA(t *testing.T) *x509.Certificate {
	t.Helper()
	return pki.ParseLeaf(t, r.GCP.CAService.State(t).Pools[r.Pool].CACertificates[0])
}

func TestGcpCasCA_Issue(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should issue the certificate the pool's CA signed, asking once in config mode", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		name := id.Short() + ".cas.test"

		// Action
		certID, got := r.o.issue(t, pki.ServerCertificate(name))

		// Assert
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		create := state.Creates[0]
		require.Equal(t, "config", create.Mode)
		require.Equal(t, r.Pool, create.Parent)
		require.NotEmpty(t, create.CertificateID)
		require.NotEmpty(t, create.RequestID)
		require.Equal(t, "2592000s", create.Lifetime)
		require.Equal(t, http.StatusOK, create.Status)
		require.Equal(t, pki.ParseLeaf(t, state.Certificates[create.Certificate].PemCertificate).Raw, leaf.Raw)
		require.Equal(t, name, leaf.Subject.CommonName)
		require.Equal(t, []string{name}, leaf.DNSNames)
		require.Equal(t, 30*24*time.Hour, leaf.NotAfter.Sub(leaf.NotBefore)+time.Second)
		require.NoError(t, leaf.CheckSignatureFrom(r.issuingCA(t)))
		record := pki.ReadCertificate(t, r.o.Operator, certID).JSON200.Certificate
		require.True(t, record.NotAfter.Equal(leaf.NotAfter), "Infisical recorded notAfter %s for a certificate valid until %s", record.NotAfter, leaf.NotAfter)
		r.GCP.CAService.ExpectEvent[oauth.GCPCASCertificateIssued](t, func(e oauth.GCPCASCertificateIssued) bool {
			return e.Name == create.Certificate && e.Serial == leaf.SerialNumber.Text(16)
		})
	})

	t.Run("should keep the shorter lifetime the pool's policy gave the certificate", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google shortens a lifetime past the pool's maximum without saying so, so the
			validity Infisical records has to come from the certificate rather than the TTL it asked for.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, &oauth.GCPIssuancePolicy{MaximumLifetime: "604800s"})

		// Action
		certID, got := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

		// Assert
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.Equal(t, 7*24*time.Hour, leaf.NotAfter.Sub(leaf.NotBefore)+time.Second)
		require.Equal(t, "2592000s", r.GCP.CAService.State(t).Creates[0].Lifetime)
		record := pki.ReadCertificate(t, r.o.Operator, certID).JSON200.Certificate
		require.True(t, record.NotAfter.Equal(leaf.NotAfter), "Infisical recorded notAfter %s for a certificate valid until %s", record.NotAfter, leaf.NotAfter)
	})

	t.Run("should retry a create Google answered 503 with the same certificate id and request id, and keep one certificate", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The fake signs and stores the certificate before answering 503, as when Google's
			answer is lost on the way back. Only a retry with the same request id gets that
			certificate back; any other id would leave a second certificate at Google or a 409.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		r.GCP.CAService.Seed(t, oauth.FailGCPCertificateCreates(oauth.GCPCASFailure{Count: 1, Code: http.StatusServiceUnavailable, AfterIssue: true}))

		// Action
		_, got := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

		// Assert
		state := r.GCP.CAService.State(t)
		require.GreaterOrEqual(t, len(state.Creates), 2)
		first, last := state.Creates[0], state.Creates[len(state.Creates)-1]
		require.Equal(t, http.StatusServiceUnavailable, first.Status)
		require.Equal(t, http.StatusOK, last.Status)
		for _, c := range state.Creates {
			require.Equal(t, first.CertificateID, c.CertificateID)
			require.Equal(t, first.RequestID, c.RequestID)
		}
		require.Len(t, state.Certificates, 1)
		require.Equal(t, pki.ParseLeaf(t, state.Certificates[last.Certificate].PemCertificate).Raw, pki.ParseLeaf(t, *got.JSON200.Certificate).Raw)
	})

	t.Run("should read back the certificate Google issued before its 503 once the request id has expired, and keep one certificate", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `An Enterprise pool keeps each certificate under the certificate id Infisical derives
			from the request, so a resend Google no longer matches by request id gets ALREADY_EXISTS and
			Infisical reads that certificate back instead of leaving it at Google.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		r.GCP.CAService.Seed(t,
			oauth.FailGCPCertificateCreates(oauth.GCPCASFailure{Count: 1, Code: http.StatusServiceUnavailable, AfterIssue: true}),
			oauth.ExpireGCPRequestIDs())

		// Action
		_, got := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

		// Assert
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 2)
		require.Equal(t, http.StatusServiceUnavailable, state.Creates[0].Status)
		require.Equal(t, http.StatusConflict, state.Creates[1].Status)
		require.Equal(t, state.Creates[0].CertificateID, state.Creates[1].CertificateID)
		require.Len(t, state.Certificates, 1)
		require.Positive(t, r.certificateReads(t))
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		for _, stored := range state.Certificates {
			require.Equal(t, pki.ParseLeaf(t, stored.PemCertificate).Raw, leaf.Raw)
		}
	})

	t.Run("should issue with the key the first run generated when Google's answers to that run's creates were lost", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google signs the first create, and that answer and the three resends inside the call are
			lost, so the job runs again and gets the certificate Google issued for the first run's key.
			The second run must send the key the first run saved, or that certificate would not match
			the key Infisical returns.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		r.GCP.CAService.Seed(t, oauth.FailGCPCertificateCreates(oauth.GCPCASFailure{Count: 4, Code: http.StatusServiceUnavailable, AfterIssue: true}))

		// Action
		_, got := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

		// Assert
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 5)
		for _, c := range state.Creates[:4] {
			require.Equal(t, http.StatusServiceUnavailable, c.Status)
		}
		require.Equal(t, http.StatusOK, state.Creates[4].Status)
		require.True(t, state.Creates[4].Replayed)
		require.Len(t, state.Certificates, 1)
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.Equal(t, pki.ParseLeaf(t, state.Certificates[state.Creates[4].Certificate].PemCertificate).Raw, leaf.Raw)
		require.NotNil(t, got.JSON200.PrivateKey)
		require.Equal(t, leaf.PublicKey, pki.ParsePrivateKey(t, *got.JSON200.PrivateKey).Public(), "the returned key is not the certificate's")
	})

	for _, tier := range []string{oauth.GCPTierEnterprise, oauth.GCPTierDevOps} {
		t.Run("should issue from a "+tier+" pool once Google stops answering 429, resending the same request", func(t *testing.T) {
			t.Parallel()
			spec.Why(t, `A 429 means Google turned the create away without issuing, so Infisical asks again
				on both tiers: first inside the call, then by running the job again with the key it saved.`)

			// Setup
			tn := h.NewTenant(t)
			r := newGcpCasRigOn(t, tn, oauth.GCPCaPool{Tier: tier})
			r.GCP.CAService.Seed(t, oauth.FailGCPCertificateCreates(oauth.GCPCASFailure{Count: 4, Code: http.StatusTooManyRequests}))

			// Action
			_, got := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

			// Assert
			state := r.GCP.CAService.State(t)
			require.Len(t, state.Creates, 5)
			for _, c := range state.Creates[:4] {
				require.Equal(t, http.StatusTooManyRequests, c.Status)
			}
			last := state.Creates[4]
			require.Equal(t, http.StatusOK, last.Status)
			for _, c := range state.Creates {
				require.Equal(t, last.CertificateID, c.CertificateID)
				require.Equal(t, last.RequestID, c.RequestID)
			}
			leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
			require.NotNil(t, got.JSON200.PrivateKey)
			require.Equal(t, leaf.PublicKey, pki.ParsePrivateKey(t, *got.JSON200.PrivateKey).Public(), "the returned key is not the certificate's")
			if tier == oauth.GCPTierEnterprise {
				require.Len(t, state.Certificates, 1)
			} else {
				require.Empty(t, state.Certificates)
			}
		})
	}

	t.Run("should fail the request with Google's reason, without retrying, when the pool has no enabled CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		seedGcpCasPool(t, r.GCP, oauth.GCPCaPool{Name: r.Pool, CAState: "DISABLED"})

		// Action
		got := r.o.Settled(t, r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test")).JSON200.CertificateRequestId)

		// Assert
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Contains(t, *got.JSON200.ErrorMessage, "no enabled CAs")
		require.NotContains(t, *got.JSON200.ErrorMessage, "Request failed with status code")
		require.Nil(t, got.JSON200.Certificate)
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		require.Empty(t, state.Certificates)
	})
}

func TestGcpCasCA_Lifecycle(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should renew with a second certificate under a new certificate id", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		certID, first := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

		// Action
		got := r.o.Settled(t, r.o.renew(t, certID, map[string]any{}))

		// Assert
		require.Equalf(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.NotEqual(t, pki.ParseLeaf(t, *first.JSON200.Certificate).SerialNumber, leaf.SerialNumber)
		require.NoError(t, leaf.CheckSignatureFrom(r.issuingCA(t)))
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 2)
		require.NotEqual(t, state.Creates[0].CertificateID, state.Creates[1].CertificateID)
		require.NotEqual(t, state.Creates[0].RequestID, state.Creates[1].RequestID)
		require.Len(t, state.Certificates, 2)
		require.Equal(t, pki.ParseLeaf(t, state.Certificates[state.Creates[1].Certificate].PemCertificate).Raw, leaf.Raw)
	})

	for _, reason := range []struct {
		infisical api.RevokeCertificateJSONBodyRevocationReason
		google    string
	}{
		{api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE, "KEY_COMPROMISE"},
		{api.RevokeCertificateJSONBodyRevocationReasonCACOMPROMISE, "CERTIFICATE_AUTHORITY_COMPROMISE"},
	} {
		t.Run("should revoke the certificate at Google with "+reason.google+" for "+string(reason.infisical), func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			r := newGcpCasRig(t, tn, nil)
			certID, _ := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))
			name := r.GCP.CAService.State(t).Creates[0].Certificate

			// Action
			res := pki.RevokeRequest(t, tn.Admin, certID, reason.infisical)

			// Assert
			require.Equalf(t, http.StatusOK, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
			r.GCP.CAService.ExpectEvent[oauth.GCPCASCertificateRevoked](t, func(e oauth.GCPCASCertificateRevoked) bool {
				return e.Name == name && e.Reason == reason.google
			})
			require.Equal(t, reason.google, r.GCP.CAService.State(t).Certificates[name].RevocationDetails.RevocationState)
			require.Equal(t, "revoked", r.o.certificateStatus(t, certID))
		})
	}

	t.Run("should leave the certificate active when Google refuses to revoke it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		certID, _ := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))
		name := r.GCP.CAService.State(t).Creates[0].Certificate
		r.GCP.CAService.Seed(t, oauth.DenyGCPPermissions(oauth.GCPPermCertificatesUpdate))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.NotContains(t, apierr.Message(res.Body), "Request failed with status code")
		require.Equal(t, "active", r.o.certificateStatus(t, certID))
		state := r.GCP.CAService.State(t)
		require.Nil(t, state.Certificates[name].RevocationDetails)
		require.Len(t, state.Revokes, 1)
		require.Equal(t, name, state.Revokes[0].Certificate)
		require.Equal(t, "KEY_COMPROMISE", state.Revokes[0].Reason)
		require.Equal(t, http.StatusForbidden, state.Revokes[0].Status)
	})
}

// certificateReads counts the CA's reads of a single certificate at Google.
func (r gcpCasRig) certificateReads(t *testing.T) int {
	t.Helper()
	n := 0
	for _, c := range r.GCP.CAService.Calls(t) {
		if c.Method == http.MethodGet && strings.Contains(c.Path, "/certificates/") {
			n++
		}
	}
	return n
}

func TestGcpCasCA_DevOps(t *testing.T) {
	t.Parallel()
	h := harness.From(t)
	devops := oauth.GCPCaPool{Tier: oauth.GCPTierDevOps}

	t.Run("should issue from a DevOps pool without reading the certificate back", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRigOn(t, tn, devops)
		name := id.Short() + ".cas.test"

		// Action
		certID, got := r.o.issue(t, pki.ServerCertificate(name))

		// Assert
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.Equal(t, name, leaf.Subject.CommonName)
		require.NoError(t, leaf.CheckSignatureFrom(r.issuingCA(t)))
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		require.Equal(t, http.StatusOK, state.Creates[0].Status)
		require.Empty(t, state.Certificates)
		require.Zero(t, r.certificateReads(t))
		r.GCP.CAService.ExpectEvent[oauth.GCPCASCertificateIssued](t, func(e oauth.GCPCASCertificateIssued) bool {
			return e.Name == state.Creates[0].Certificate && e.Serial == leaf.SerialNumber.Text(16)
		})
		record := pki.ReadCertificate(t, r.o.Operator, certID).JSON200.Certificate
		require.True(t, record.NotAfter.Equal(leaf.NotAfter), "Infisical recorded notAfter %s for a certificate valid until %s", record.NotAfter, leaf.NotAfter)
	})

	t.Run("should renew a DevOps pool's certificate with a second certificate", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRigOn(t, tn, devops)
		certID, first := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

		// Action
		got := r.o.Settled(t, r.o.renew(t, certID, map[string]any{}))

		// Assert
		require.Equalf(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.NotEqual(t, pki.ParseLeaf(t, *first.JSON200.Certificate).SerialNumber, leaf.SerialNumber)
		require.NoError(t, leaf.CheckSignatureFrom(r.issuingCA(t)))
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 2)
		require.NotEqual(t, state.Creates[0].RequestID, state.Creates[1].RequestID)
		require.Empty(t, state.Certificates)
		require.Zero(t, r.certificateReads(t))
	})

	t.Run("should refuse to revoke a DevOps pool's certificate before asking Google", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google Cloud CA Service revokes only in Enterprise tier pools, so Infisical refuses
			rather than send a revocation Google can't carry out, and the certificate stays active.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRigOn(t, tn, devops)
		certID, _ := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "Certificates issued from a DevOps tier pool can't be revoked. Google Cloud CA Service supports revoking only in Enterprise tier pools.", apierr.Message(res.Body))
		require.Equal(t, "active", r.o.certificateStatus(t, certID))
		require.Empty(t, r.GCP.CAService.State(t).Revokes)
	})

	t.Run("should fail the request, without asking Google again, when Google's answer to the create was lost", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A DevOps pool ignores the certificate id and keeps nothing to read back, so only the
			request id could stop a resend from issuing a second certificate, and Infisical doesn't rely
			on it. The fake signs the certificate before answering 503.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRigOn(t, tn, devops)
		r.GCP.CAService.Seed(t, oauth.FailGCPCertificateCreates(oauth.GCPCASFailure{Count: 1, Code: http.StatusServiceUnavailable, AfterIssue: true}))

		// Action
		got := r.o.Settled(t, r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test")).JSON200.CertificateRequestId)

		// Assert
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Equal(t, "Certificate issuance failed: Google Cloud CA Service didn't confirm the certificate request for CA pool '"+r.Pool+"' (HTTP 503 UNAVAILABLE). It may have issued the certificate, but a DevOps tier pool keeps no copy Infisical can read back, so Infisical didn't ask again in case that issued a second one. Request the certificate again if you still need it.", *got.JSON200.ErrorMessage)
		require.Nil(t, got.JSON200.Certificate)
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		require.Equal(t, http.StatusServiceUnavailable, state.Creates[0].Status)
		require.Zero(t, r.certificateReads(t))
		r.GCP.CAService.ExpectEvent[oauth.GCPCASCertificateIssued](t, func(e oauth.GCPCASCertificateIssued) bool {
			return e.RequestID == state.Creates[0].RequestID
		})
	})

	t.Run("should fail the request, without asking Google again, when the connection drops after the create was sent", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A dropped connection doesn't say whether Google issued, and a DevOps pool keeps nothing
			to read back, so Infisical stops rather than risk a second certificate.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRigOn(t, tn, devops)
		create := "/v1/" + r.Pool + "/certificates"
		r.GCP.CAService.Fail(t, http.MethodPost, create, 0, fakenet.Times(1), fakenet.Hangup())

		// Action
		got := r.o.Settled(t, r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test")).JSON200.CertificateRequestId)

		// Assert
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Contains(t, *got.JSON200.ErrorMessage, "Certificate issuance failed: Google Cloud CA Service didn't confirm the certificate request for CA pool '"+r.Pool+"'")
		require.Contains(t, *got.JSON200.ErrorMessage, "so Infisical didn't ask again in case that issued a second one.")
		require.Nil(t, got.JSON200.Certificate)
		require.Equal(t, 1, r.GCP.CAService.Received(t, http.MethodPost, create))
		require.Empty(t, r.GCP.CAService.State(t).Creates)
	})

	t.Run("should fail the request, without reading anything back, when Google answers ALREADY_EXISTS", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `On an Enterprise pool Infisical reads the certificate back by its id. A DevOps pool
			keeps nothing to read, so the request fails and says to request the certificate again.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRigOn(t, tn, devops)
		create := "/v1/" + r.Pool + "/certificates"
		r.GCP.CAService.Fail(t, http.MethodPost, create, http.StatusConflict,
			fakenet.Body(`{"error":{"code":409,"message":"Requested entity already exists","status":"ALREADY_EXISTS"}}`))

		// Action
		got := r.o.Settled(t, r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test")).JSON200.CertificateRequestId)

		// Assert
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Equal(t, "Certificate issuance failed: Google Cloud CA Service may already have issued this certificate from CA pool '"+r.Pool+"', but a DevOps tier pool keeps no copy Infisical can read back. Request the certificate again.", *got.JSON200.ErrorMessage)
		require.Nil(t, got.JSON200.Certificate)
		require.GreaterOrEqual(t, r.GCP.CAService.Received(t, http.MethodPost, create), 1)
		require.Zero(t, r.certificateReads(t))
	})
}

func TestGcpCasCA_Refuse(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a CA certificate before asking Google", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		body := pki.ServerCertificate(id.Short() + ".cas.test")
		body.Attributes.BasicConstraints = &struct {
			IsCA       bool `json:"isCA"`
			PathLength *int `json:"pathLength,omitempty"`
		}{IsCA: true}

		// Action
		res := pki.Request(t, r.o.Operator, r.o.App, r.o.Profile, body)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "CA certificate issuance is not supported for this external certificate authority.", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, pki.CertManager(t, tn), r.o.Profile))
		require.Empty(t, r.GCP.CAService.State(t).Creates)
	})

	t.Run("should refuse a request carrying a custom extension before asking Google", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		body := pki.ServerCertificate(id.Short() + ".cas.test")
		body.Attributes.CustomExtensions = &[]struct {
			Critical *bool   `json:"critical,omitempty"`
			Oid      string  `json:"oid"`
			Value    *string `json:"value,omitempty"`
		}{{Oid: "1.3.6.1.4.1.311.20.2", Value: new("WebServer")}}

		// Action
		res := pki.Request(t, r.o.Operator, r.o.App, r.o.Profile, body)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "Google Cloud CA Service certificate authorities cannot carry custom extensions, but this request resolved 1 of them. Update the certificate profile.", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, pki.CertManager(t, tn), r.o.Profile))
		require.Empty(t, r.GCP.CAService.State(t).Creates)
	})

	t.Run("should refuse a UPN subject alternative name before asking Google", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Infisical sends Google only DNS, IP address, email and URI names, so a UPN name could
			never be issued. Refusing at submit keeps an approver from approving a request that can only fail.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca := newGcpCasCA(t, tn, proj, nil)
		policy := pki.AllowAll(t)
		sans := append(*policy.Sans, (*policy.Sans)[0])
		sans[len(sans)-1].Type = "upn"
		policy.Sans = &sans
		o := orderIssuerOn(t, proj, pki.NewProfile(t, proj, pki.CA{ID: ca.ID}, pki.NewPolicy(t, proj, policy)))
		body := pki.ServerCertificate(id.Short() + ".cas.test")
		alt := append(*body.Attributes.AltNames, struct {
			Type  api.CreateCertificateJSONBodyAttributesAltNamesType `json:"type"`
			Value string                                              `json:"value"`
		}{Type: "upn", Value: "alice@corp.example"})
		body.Attributes.AltNames = &alt

		// Action
		res := pki.Request(t, o.Operator, o.App, o.Profile, body)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "Infisical can't request a UPN subject alternative name from Google Cloud CA Service. Use DNS names, IP addresses, email addresses or URIs.", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, proj, o.Profile))
		require.Empty(t, ca.GCP.CAService.State(t).Creates)
	})

	t.Run("should refuse a code signing signer on the CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)

		// Action
		res, err := tn.Admin.API.CreateSignerWithResponse(t.Context(), api.CreateSignerJSONRequestBody{
			ProjectId:          new(pki.CertManager(t, tn).ID.String()),
			Name:               "signer-" + id.Short(),
			CaId:               &r.ID,
			CommonName:         new("Harness Code Signing"),
			CertificateTtlDays: new(30),
			KeyAlgorithm:       new(api.CreateSignerJSONBodyKeyAlgorithmRSA2048),
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "Code signing is only supported on Internal CAs, AWS Private CA, Azure AD CS, ADCS, and DigiCert. Pick a different certificate authority.", apierr.Message(res.Body))
		require.Empty(t, r.GCP.CAService.State(t).Creates)
	})
}

package externalca_test

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"net"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/google/uuid"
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
		require.Len(t, state.Creates, 4)
		for _, c := range state.Creates {
			require.Equal(t, http.StatusServiceUnavailable, c.Status)
		}
		require.Len(t, state.Certificates, 1)
		var storedPem string
		for _, cert := range state.Certificates {
			storedPem = cert.PemCertificate
		}
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.Equal(t, pki.ParseLeaf(t, storedPem).Raw, leaf.Raw)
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

	t.Run("should fail a common name over 64 characters with Google's reason on one line", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google splits this refusal over two lines with the two characters backslash and n,
			which every surface showing the request's error would print as written.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		domain := id.Short() + ".cas.test"
		name := strings.Repeat("a", 64-len(domain)) + "." + domain

		// Action
		got := r.o.Settled(t, r.o.order(t, pki.ServerCertificate(name)).JSON200.CertificateRequestId)

		// Assert
		require.Len(t, name, 65)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Equal(t, "Certificate issuance failed: Google Cloud CA Service refused to issue a certificate from CA pool '"+r.Pool+"' (INVALID_ARGUMENT): The CreateCertificateRequest proto is invalid: certificate.config.subject_config.subject.common_name: Field `common_name` exceeds maximum length of `64` specified in RFC 5280.", *got.JSON200.ErrorMessage)
		require.NotContains(t, *got.JSON200.ErrorMessage, `\n`)
		require.NotContains(t, *got.JSON200.ErrorMessage, "\n")
		require.Nil(t, got.JSON200.Certificate)
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		require.Empty(t, state.Certificates)
	})

	t.Run("should fail the request naming the create permission, not the pool name, when Google denies the create", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		r.GCP.CAService.Seed(t, oauth.DenyGCPPermissions(oauth.GCPPermCertificatesCreate))
		numberedPool := strings.TrimSuffix(oauth.GCPCertificateName(r.Pool, ""), "/certificates/")

		// Action
		got := r.o.Settled(t, r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test")).JSON200.CertificateRequestId)

		// Assert
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Equal(t, "Certificate issuance failed: Google denied the GCP connection permission to issue a certificate from CA pool '"+r.Pool+"': Permission 'privateca.certificates.create' denied on '"+numberedPool+"'. Check that the connection's service account has privateca.certificates.create on the CA pool and that no VPC Service Controls perimeter blocks Infisical.", *got.JSON200.ErrorMessage)
		require.Nil(t, got.JSON200.Certificate)
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		require.Equal(t, http.StatusForbidden, state.Creates[0].Status)
		require.Empty(t, state.Certificates)
	})

	t.Run("should fail the request saying Google issued the certificate when Google denies reading it back", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google keeps the certificate whose answer was lost, and the resend after the request
			id expired gets ALREADY_EXISTS. With the read back denied, that certificate stays at Google
			and Infisical has no copy of it, so the message has to say so.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		r.GCP.CAService.Seed(t,
			oauth.FailGCPCertificateCreates(oauth.GCPCASFailure{Count: 1, Code: http.StatusServiceUnavailable, AfterIssue: true}),
			oauth.ExpireGCPRequestIDs(),
			oauth.DenyGCPPermissions(oauth.GCPPermCertificatesGet))

		// Action
		got := r.o.Settled(t, r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test")).JSON200.CertificateRequestId)

		// Assert
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 2)
		require.Equal(t, http.StatusConflict, state.Creates[1].Status)
		require.Len(t, state.Certificates, 1)
		name := r.Pool + "/certificates/" + state.Creates[0].CertificateID
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Equal(t, "Certificate issuance failed: Google denied the GCP connection permission to read certificate '"+name+"': Read access to project "+pki.GcpCasProject+" was denied. Check that the connection's service account has privateca.certificates.get on the CA pool and that no VPC Service Controls perimeter blocks Infisical. Google Cloud CA Service already issued this certificate. Revoke it there if you won't use it, then request the certificate again.", *got.JSON200.ErrorMessage)
		require.Nil(t, got.JSON200.Certificate)
	})

	t.Run("should fail the request as disabled, without asking Google, when the CA was disabled", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		disabled := updateGcpCas(t, tn.Admin, r.ID, map[string]any{"status": "disabled"})
		require.Equalf(t, http.StatusOK, disabled.StatusCode(), "disabling the CA: %s", apierr.Body(disabled.Body))
		name := readGcpCas(t, tn.Admin, r.ID)["name"].(string)

		// Action
		res := r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test"))

		// Assert
		require.Equal(t, new(api.CreateCertificate200JSONResponseBodyStatusPending), res.JSON200.Status)
		got := r.o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Equal(t, "Certificate issuance failed: Certificate Authority '"+name+"' is disabled, so it can't issue certificates. Enable it and request the certificate again.", *got.JSON200.ErrorMessage)
		require.Nil(t, got.JSON200.Certificate)
		require.Empty(t, r.GCP.CAService.State(t).Creates)
	})

	t.Run("should issue for a CSR's EC P-256 key, subject and IP, email and URI names", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google never sees the CSR in config mode, so Infisical has to carry the CSR's subject,
			names and key into the config itself.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasEveryNameRig(t, tn)
		name := id.Short() + ".cas.test"
		subject, sans := everyName(name)
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		require.NoError(t, err)
		body := pki.ServerCertificate(name)
		body.Attributes.CommonName, body.Attributes.AltNames = nil, nil
		body.Attributes.KeyAlgorithm, body.Attributes.SignatureAlgorithm = nil, nil
		body.Csr = new(everyNameCSR(t, key, subject, sans))

		// Action
		certID, got := r.o.issue(t, body)

		// Assert
		create := r.GCP.CAService.State(t).Creates[0]
		require.Equal(t, &subject, create.Config.SubjectConfig.Subject)
		require.Equal(t, &sans, create.Config.SubjectConfig.SubjectAltName)
		sent, err := base64.StdEncoding.DecodeString(create.Config.PublicKey.Key)
		require.NoError(t, err)
		block, _ := pem.Decode(sent)
		require.NotNil(t, block, "the public key Google got is not PEM: %q", sent)
		spki, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
		require.NoError(t, err)
		require.Equal(t, spki, block.Bytes, "Google was not sent the CSR's key")
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		requireEveryName(t, leaf, subject, sans)
		require.True(t, key.PublicKey.Equal(leaf.PublicKey), "the certificate is not for the CSR's key")
		require.NoError(t, leaf.CheckSignatureFrom(r.issuingCA(t)))
		record := pki.ReadCertificate(t, r.o.Operator, certID).JSON200.Certificate
		require.Equal(t, hex.EncodeToString(leaf.SerialNumber.Bytes()), record.SerialNumber)
		require.Equal(t, new("EC_prime256v1"), record.KeyAlgorithm)
		require.False(t, record.HasPrivateKey, "Infisical holds no key for a CSR")
	})

	t.Run("should issue an EC P-256 key with the request's IP, email and URI names and full subject", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasEveryNameRig(t, tn)
		name := id.Short() + ".cas.test"
		subject, sans := everyName(name)
		body := everyNameRequest(subject, sans)

		// Action
		certID, got := r.o.issue(t, body)

		// Assert
		create := r.GCP.CAService.State(t).Creates[0]
		require.Equal(t, &subject, create.Config.SubjectConfig.Subject)
		require.Equal(t, &sans, create.Config.SubjectConfig.SubjectAltName)
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		requireEveryName(t, leaf, subject, sans)
		pub, ok := leaf.PublicKey.(*ecdsa.PublicKey)
		require.Truef(t, ok, "the certificate's key is %T", leaf.PublicKey)
		require.Equal(t, elliptic.P256(), pub.Curve)
		require.NotNil(t, got.JSON200.PrivateKey)
		require.Equal(t, leaf.PublicKey, pki.ParsePrivateKey(t, *got.JSON200.PrivateKey).Public(), "the returned key is not the certificate's")
		record := pki.ReadCertificate(t, r.o.Operator, certID).JSON200.Certificate
		require.Equal(t, hex.EncodeToString(leaf.SerialNumber.Bytes()), record.SerialNumber)
		require.Equal(t, new("EC_prime256v1"), record.KeyAlgorithm)
		require.Equal(t, &subject.Organization, record.SubjectOrganization)
		require.Equal(t, &subject.OrganizationalUnit, record.SubjectOrganizationalUnit)
		require.Equal(t, &subject.CountryCode, record.SubjectCountry)
		require.Equal(t, &subject.Locality, record.SubjectLocality)
	})

	for _, tier := range []string{oauth.GCPTierEnterprise, oauth.GCPTierDevOps} {
		t.Run("should issue from a "+tier+" pool once Google stops answering a create ABORTED, asking again", func(t *testing.T) {
			t.Parallel()
			spec.Why(t, `ABORTED, like a 429, means Google turned the create away without issuing, so asking
				again can't leave a second certificate on either tier.`)

			// Setup
			tn := h.NewTenant(t)
			r := newGcpCasRigOn(t, tn, oauth.GCPCaPool{Tier: tier})
			create := "/v1/" + r.Pool + "/certificates"
			r.GCP.CAService.Fail(t, http.MethodPost, create, http.StatusConflict, fakenet.Times(1),
				fakenet.Body(`{"error":{"code":409,"message":"The operation was aborted.","status":"ABORTED"}}`))

			// Action
			_, got := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))

			// Assert
			require.Equal(t, 2, r.GCP.CAService.Received(t, http.MethodPost, create))
			state := r.GCP.CAService.State(t)
			require.Len(t, state.Creates, 1)
			require.Equal(t, http.StatusOK, state.Creates[0].Status)
			leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
			r.GCP.CAService.ExpectEvent[oauth.GCPCASCertificateIssued](t, func(e oauth.GCPCASCertificateIssued) bool {
				return e.Name == state.Creates[0].Certificate && e.Serial == leaf.SerialNumber.Text(16)
			})
			require.NotNil(t, got.JSON200.PrivateKey)
			require.Equal(t, leaf.PublicKey, pki.ParsePrivateKey(t, *got.JSON200.PrivateKey).Public(), "the returned key is not the certificate's")
		})
	}
}

// newGcpCasEveryNameRig is a gcpCasRig whose policy also allows every subject field and
// every SAN type Google issues.
func newGcpCasEveryNameRig(t *testing.T, tn *harness.Tenant) gcpCasRig {
	t.Helper()
	proj := pki.CertManager(t, tn)
	ca := newGcpCasCA(t, proj, nil)
	policy := pki.AllowAll(t)
	for _, field := range []api.CreateCertificatePolicyJSONBodySubject0Type{
		api.CreateCertificatePolicyJSONBodySubject0TypeOrganization, api.CreateCertificatePolicyJSONBodySubject0TypeOrganizationalUnit,
		api.CreateCertificatePolicyJSONBodySubject0TypeCountry, api.CreateCertificatePolicyJSONBodySubject0TypeState,
		api.CreateCertificatePolicyJSONBodySubject0TypeLocality,
	} {
		var item api.CreateCertificatePolicyJSONBody_Subject_Item
		require.NoError(t, item.FromCreateCertificatePolicyJSONBodySubject0(api.CreateCertificatePolicyJSONBodySubject0{Type: field, Allowed: &[]string{"*"}}))
		*policy.Subject = append(*policy.Subject, item)
	}
	for _, kind := range []api.CreateCertificatePolicyJSONBodySansType{
		api.CreateCertificatePolicyJSONBodySansTypeIpAddress, api.CreateCertificatePolicyJSONBodySansTypeEmail, api.CreateCertificatePolicyJSONBodySansTypeUri,
	} {
		san := (*policy.Sans)[0]
		san.Type = kind
		*policy.Sans = append(*policy.Sans, san)
	}
	return gcpCasRig{GcpCasCA: ca, o: orderIssuerOn(t, proj, pki.NewProfile(t, proj, ca.CA, pki.NewPolicy(t, proj, policy)))}
}

// everyName is a subject with every field Google takes and a name of each SAN type it
// issues, as Infisical should send them to Google for a certificate named name.
func everyName(name string) (oauth.GCPSubject, oauth.GCPSubjectAltNames) {
	return oauth.GCPSubject{CommonName: name, CountryCode: "US", Organization: "Harness Org", OrganizationalUnit: "Platform", Locality: "San Francisco", Province: "California"},
		oauth.GCPSubjectAltNames{DNSNames: []string{name}, IPAddresses: []string{"10.20.30.40"}, EmailAddresses: []string{"ops@" + name}, URIs: []string{"spiffe://" + name + "/workload"}}
}

// everyNameCSR is a PEM CSR on key for everyName's subject and names.
func everyNameCSR(t *testing.T, key *ecdsa.PrivateKey, subject oauth.GCPSubject, sans oauth.GCPSubjectAltNames) string {
	t.Helper()
	req := &x509.CertificateRequest{
		Subject: pkix.Name{
			CommonName: subject.CommonName, Country: []string{subject.CountryCode}, Organization: []string{subject.Organization},
			OrganizationalUnit: []string{subject.OrganizationalUnit}, Locality: []string{subject.Locality}, Province: []string{subject.Province},
		},
		DNSNames:       sans.DNSNames,
		EmailAddresses: sans.EmailAddresses,
	}
	for _, ip := range sans.IPAddresses {
		req.IPAddresses = append(req.IPAddresses, net.ParseIP(ip))
	}
	for _, raw := range sans.URIs {
		u, err := url.Parse(raw)
		require.NoError(t, err)
		req.URIs = append(req.URIs, u)
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, req, key)
	require.NoError(t, err)
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der}))
}

// everyNameRequest asks for an EC P-256 certificate with everyName's subject and names.
func everyNameRequest(subject oauth.GCPSubject, sans oauth.GCPSubjectAltNames) api.CreateCertificateJSONRequestBody {
	body := pki.ServerCertificate(subject.CommonName)
	a := body.Attributes
	a.KeyAlgorithm = new(api.CreateCertificateJSONBodyAttributesKeyAlgorithmECPrime256v1)
	a.SignatureAlgorithm = new(api.CreateCertificateJSONBodyAttributesSignatureAlgorithmECDSASHA256)
	a.Organization, a.OrganizationalUnit, a.Country = &subject.Organization, &subject.OrganizationalUnit, &subject.CountryCode
	a.State, a.Locality = &subject.Province, &subject.Locality
	for _, kind := range []struct {
		Type   api.CreateCertificateJSONBodyAttributesAltNamesType
		Values []string
	}{
		{api.CreateCertificateJSONBodyAttributesAltNamesTypeIpAddress, sans.IPAddresses},
		{api.CreateCertificateJSONBodyAttributesAltNamesTypeEmail, sans.EmailAddresses},
		{api.CreateCertificateJSONBodyAttributesAltNamesTypeUri, sans.URIs},
	} {
		for _, v := range kind.Values {
			*a.AltNames = append(*a.AltNames, struct {
				Type  api.CreateCertificateJSONBodyAttributesAltNamesType `json:"type"`
				Value string                                              `json:"value"`
			}{Type: kind.Type, Value: v})
		}
	}
	return body
}

// requireEveryName requires a certificate to carry everyName's subject and names.
func requireEveryName(t *testing.T, leaf *x509.Certificate, subject oauth.GCPSubject, sans oauth.GCPSubjectAltNames) {
	t.Helper()
	require.Equal(t, subject.CommonName, leaf.Subject.CommonName)
	require.Equal(t, []string{subject.CountryCode}, leaf.Subject.Country)
	require.Equal(t, []string{subject.Organization}, leaf.Subject.Organization)
	require.Equal(t, []string{subject.OrganizationalUnit}, leaf.Subject.OrganizationalUnit)
	require.Equal(t, []string{subject.Locality}, leaf.Subject.Locality)
	require.Equal(t, []string{subject.Province}, leaf.Subject.Province)
	require.Equal(t, sans.DNSNames, leaf.DNSNames)
	require.Equal(t, sans.EmailAddresses, leaf.EmailAddresses)
	ips := []string{}
	for _, ip := range leaf.IPAddresses {
		ips = append(ips, ip.String())
	}
	require.Equal(t, sans.IPAddresses, ips)
	uris := []string{}
	for _, u := range leaf.URIs {
		uris = append(uris, u.String())
	}
	require.Equal(t, sans.URIs, uris)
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
		{api.RevokeCertificateJSONBodyRevocationReasonUNSPECIFIED, "REVOCATION_REASON_UNSPECIFIED"},
		{api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE, "KEY_COMPROMISE"},
		{api.RevokeCertificateJSONBodyRevocationReasonCACOMPROMISE, "CERTIFICATE_AUTHORITY_COMPROMISE"},
		{api.RevokeCertificateJSONBodyRevocationReasonAFFILIATIONCHANGED, "AFFILIATION_CHANGED"},
		{api.RevokeCertificateJSONBodyRevocationReasonSUPERSEDED, "SUPERSEDED"},
		{api.RevokeCertificateJSONBodyRevocationReasonCESSATIONOFOPERATION, "CESSATION_OF_OPERATION"},
		{api.RevokeCertificateJSONBodyRevocationReasonCERTIFICATEHOLD, "CERTIFICATE_HOLD"},
		{api.RevokeCertificateJSONBodyRevocationReasonPRIVILEGEWITHDRAWN, "PRIVILEGE_WITHDRAWN"},
		{api.RevokeCertificateJSONBodyRevocationReasonAACOMPROMISE, "ATTRIBUTE_AUTHORITY_COMPROMISE"},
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
		require.Equal(t, "Google denied the GCP connection permission to revoke certificate '"+name+"': Permission 'privateca.certificates.update' denied on '"+name+"'. Check that the connection's service account has privateca.certificates.update on the CA pool and that no VPC Service Controls perimeter blocks Infisical.", apierr.Message(res.Body))
		require.Equal(t, "active", r.o.certificateStatus(t, certID))
		state := r.GCP.CAService.State(t)
		require.Nil(t, state.Certificates[name].RevocationDetails)
		require.Len(t, state.Revokes, 1)
		require.Equal(t, name, state.Revokes[0].Certificate)
		require.Equal(t, "KEY_COMPROMISE", state.Revokes[0].Reason)
		require.Equal(t, http.StatusForbidden, state.Revokes[0].Status)
	})

	t.Run("should credit Google, not the requester or their reason, when Google had already revoked the certificate", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Someone revoked the certificate in the Google Cloud console first. Google refuses the
			revoke with FAILED_PRECONDITION, which doesn't say why, so Infisical reads the certificate back
			and finds it revoked. The fake can't revoke out of band, so both answers are injected.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		certID, _ := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))
		state := r.GCP.CAService.State(t)
		name := state.Creates[0].Certificate
		revoked := *state.Certificates[name]
		revoked.RevocationDetails = &oauth.GCPRevocationDetails{RevocationState: "KEY_COMPROMISE", RevocationTime: time.Now().UTC().Format(time.RFC3339Nano)}
		r.GCP.CAService.Fail(t, http.MethodPost, "/v1/"+name+":revoke", http.StatusBadRequest, fakenet.Times(1),
			fakenet.Body(`{"error":{"code":400,"message":"Certificate `+name+` is already revoked.","status":"FAILED_PRECONDITION"}}`))
		r.GCP.CAService.Fail(t, http.MethodGet, "/v1/"+name, http.StatusOK, fakenet.Times(1), fakenet.Body(string(jsonBody(t, revoked))))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonSUPERSEDED)

		// Assert
		require.NotNilf(t, res.JSON200, "revoking returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		got := pki.ReadCertificate(t, tn.Admin, certID).JSON200.Certificate
		require.Equal(t, "revoked", got.Status)
		require.Equal(t, new(api.GetCertificate200JSONResponseBodyCertificateRevokedByActorTypePlatform), got.RevokedByActorType)
		require.Nil(t, got.RevokedByActorId)
		require.Equal(t, new(api.GetCertificate200JSONResponseBodyCertificateRevokedViaCertificateAuthority), got.RevokedVia)
		require.Equal(t, new(float32(0)), got.RevocationReason, "the reason picked in Infisical isn't Google's")
		require.Equal(t, 1, r.GCP.CAService.Received(t, http.MethodGet, "/v1/"+name))
	})

	t.Run("should keep the certificate active and say it may have been deleted when Google has no record of it", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google answers NOT_FOUND for a certificate whose pool was deleted. The fake can't delete
			a certificate, so the answer is injected.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		certID, _ := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))
		name := r.GCP.CAService.State(t).Creates[0].Certificate
		r.GCP.CAService.Fail(t, http.MethodPost, "/v1/"+name+":revoke", http.StatusNotFound,
			fakenet.Body(`{"error":{"code":404,"message":"Resource '`+name+`' was not found","status":"NOT_FOUND"}}`))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "Google Cloud CA Service has no certificate '"+name+"'. It may have been deleted along with its CA pool.", apierr.Message(res.Body))
		require.Equal(t, "active", r.o.certificateStatus(t, certID))
		require.Nil(t, r.GCP.CAService.State(t).Certificates[name].RevocationDetails)
	})

	t.Run("should revoke a certificate issued before the CA moved to another connection reaching the same pool", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The fake scopes Google by service account, so the second connection impersonates the
			same account, as a replacement connection for one account would.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		certID, _ := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))
		name := r.GCP.CAService.State(t).Creates[0].Certificate
		other := sameAccountConnection(t, tn, r.Conn)
		moved := updateGcpCas(t, tn.Admin, r.ID, map[string]any{"configuration": map[string]any{"appConnectionId": other, "caPoolName": r.Pool}})
		require.Equalf(t, http.StatusOK, moved.StatusCode(), "moving the CA: %s", apierr.Body(moved.Body))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		r.GCP.CAService.ExpectEvent[oauth.GCPCASCertificateRevoked](t, func(e oauth.GCPCASCertificateRevoked) bool {
			return e.Name == name && e.Reason == "KEY_COMPROMISE"
		})
		require.Equal(t, "revoked", r.o.certificateStatus(t, certID))
		require.Equal(t, other.String(), readGcpCas(t, tn.Admin, r.ID)["configuration"].(map[string]any)["appConnectionId"])
	})

	t.Run("should revoke a certificate in the pool that issued it after the CA moved to another pool", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Infisical keeps each certificate's full name at Google, so a revocation reaches the pool
			that issued it rather than the pool the CA points at now.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		certID, _ := r.o.issue(t, pki.ServerCertificate(id.Short()+".cas.test"))
		name := r.GCP.CAService.State(t).Creates[0].Certificate
		other := pki.GcpCasPoolName()
		seedGcpCasPool(t, r.GCP, oauth.GCPCaPool{Name: other, Tier: oauth.GCPTierEnterprise})
		moved := updateGcpCas(t, tn.Admin, r.ID, map[string]any{"configuration": map[string]any{"appConnectionId": r.Conn.ID, "caPoolName": other}})
		require.Equalf(t, http.StatusOK, moved.StatusCode(), "moving the CA: %s", apierr.Body(moved.Body))

		// Action
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.True(t, strings.HasPrefix(name, oauth.GCPCertificateName(r.Pool, "")), "%s is not in the first pool", name)
		r.GCP.CAService.ExpectEvent[oauth.GCPCASCertificateRevoked](t, func(e oauth.GCPCASCertificateRevoked) bool {
			return e.Name == name && e.Reason == "KEY_COMPROMISE"
		})
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Revokes, 1)
		require.Equal(t, name, state.Revokes[0].Certificate)
		require.Equal(t, "revoked", r.o.certificateStatus(t, certID))
	})
}

// sameAccountConnection is a second GCP connection of the tenant's impersonating conn's
// service account, so it reaches the same pools.
func sameAccountConnection(t *testing.T, tn *harness.Tenant, conn *fixture.AppConnection) uuid.UUID {
	t.Helper()
	res, err := tn.Admin.API.CreateGcpAppConnectionWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(jsonBody(t, map[string]any{
		"name":        "gcp-" + id.Short(),
		"method":      "service-account-impersonation",
		"credentials": map[string]any{"serviceAccountEmail": fixture.GCPServiceAccountEmail(tn, conn.Nonce())},
	})))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "creating the second connection: %s", apierr.Body(res.Body))
	connID, err := uuid.Parse(decode(t, res.Body)["appConnection"].(map[string]any)["id"].(string))
	require.NoError(t, err)
	return connID
}

func TestGcpCasCA_Approval(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	// held is a rig whose profile holds every request for one approval from approver, and
	// a request it is holding.
	held := func(t *testing.T) (gcpCasRig, *harness.Principal, string) {
		t.Helper()
		r := newGcpCasRig(t, h.NewTenant(t), nil)
		approver := pki.NewMember(t, r.o.App, "approver", "admin")
		pki.NewApprovalPolicy(t, r.o.App, r.o.Profile, pki.UserApprover(approver.ID))
		res := r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test"))
		require.Equal(t, new(api.CreateCertificate200JSONResponseBodyStatusPendingApproval), res.JSON200.Status)
		return r, approver, res.JSON200.CertificateRequestId
	}

	t.Run("should issue one certificate from Google once an approver approves", func(t *testing.T) {
		t.Parallel()

		// Setup
		r, approver, reqID := held(t)

		// Action
		res, err := approver.API.ApproveCertRequestApprovalRequestWithResponse(t.Context(), pki.ApprovalFor(t, r.o.App, reqID), api.ApproveCertRequestApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "approving: %s", apierr.Body(res.Body))
		got := r.o.Settled(t, reqID)
		require.Equalf(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		state := r.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		require.Equal(t, http.StatusOK, state.Creates[0].Status)
		require.Equal(t, pki.ParseLeaf(t, state.Certificates[state.Creates[0].Certificate].PemCertificate).Raw, pki.ParseLeaf(t, *got.JSON200.Certificate).Raw)
	})

	t.Run("should ask Google for nothing once an approver rejects", func(t *testing.T) {
		t.Parallel()

		// Setup
		r, approver, reqID := held(t)

		// Action
		res, err := approver.API.RejectCertRequestApprovalRequestWithResponse(t.Context(), pki.ApprovalFor(t, r.o.App, reqID), api.RejectCertRequestApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "rejecting: %s", apierr.Body(res.Body))
		got := r.o.Settled(t, reqID)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusRejected, got.JSON200.Status)
		require.Nil(t, got.JSON200.CertificateId)
		r.GCP.CAService.ExpectNoEvent[oauth.GCPCASCertificateIssued](t, nil)
		require.Empty(t, r.GCP.CAService.State(t).Creates)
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
		require.Equal(t, "Certificate request does not meet the certificate policy: CA certificate issuance is denied by this policy. The policy does not allow issuing CA certificates.", apierr.Message(res.Body))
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
		ca := newGcpCasCA(t, proj, nil)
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

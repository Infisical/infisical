package acme_test

import (
	"crypto"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/acmeca"
	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fakes/cloudflare"
	"github.com/Infisical/infisical/tests/fakes/dnsmadeeasy"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/stretchr/testify/require"
)

// dnsMadeEasyCA is the same through a DNS Made Easy zone named zoneName.
func dnsMadeEasyCA(t *testing.T, tn *harness.Tenant, proj *pki.Project, zoneName string) (pki.CA, *acmeca.ControlPlane, *dnsmadeeasy.ControlPlane) {
	t.Helper()
	conn := fixture.NewAppConnection(t, tn, fixture.DNSMadeEasyAPIKeyAppConnection)
	const zone = "1001"
	dns := dnsmadeeasy.Open(t, conn.FakenetAdmin(t), conn.Nonce())
	dns.Seed(t, dnsmadeeasy.WithZone(zone, zoneName))
	up := pki.OpenUpstreamCA(t, tn)
	return pki.NewAcmeCA(t, proj, conn, api.CreateAcmeCertificateAuthorityV1JSONBodyConfigurationDnsProviderConfigProviderDnsMadeEasy, zone, up.DirectoryURL()), up, dns
}

// route53CA is the same through a Route 53 hosted zone for zoneName, reached over an
// AWS connection.
func route53CA(t *testing.T, tn *harness.Tenant, proj *pki.Project, zoneName string) (pki.CA, *acmeca.ControlPlane, *aws.ControlPlane) {
	t.Helper()
	conn := fixture.NewAppConnection(t, tn, fixture.AWSAccessKeyAppConnection)
	zone := "Z" + id.Short()
	acct := aws.Open(t, conn.FakenetAdmin(t), conn.Nonce())
	acct.Seed(t, aws.SeedHostedZone(zone, zoneName))
	up := pki.OpenUpstreamCA(t, tn)
	return pki.NewAcmeCA(t, proj, conn, api.CreateAcmeCertificateAuthorityV1JSONBodyConfigurationDnsProviderConfigProviderRoute53, zone, up.DirectoryURL()), up, acct
}

// upstreamIssuance is how long an order waits for a certificate from the upstream CA.
// Infisical issues those one at a time across the instance, so parallel tests queue
// well past the default 30 seconds.
const upstreamWait = 2 * time.Minute

var upstreamIssuance = wait.Timeout(upstreamWait)

// allowNames narrows a policy to one common name and one DNS SAN.
func allowNames(t *testing.T, commonName, dnsName string) api.CreateCertificatePolicyJSONRequestBody {
	t.Helper()
	body := pki.AllowAll(t)
	var cn api.CreateCertificatePolicyJSONBody_Subject_Item
	require.NoError(t, cn.FromCreateCertificatePolicyJSONBodySubject0(api.CreateCertificatePolicyJSONBodySubject0{
		Type:    api.CreateCertificatePolicyJSONBodySubject0TypeCommonName,
		Allowed: &[]string{commonName},
	}))
	body.Subject = &[]api.CreateCertificatePolicyJSONBody_Subject_Item{cn}
	(*body.Sans)[0].Allowed = &[]string{dnsName}
	return body
}

// withCertificateKey creates the project's certificate KMS key before parallel subtests
// run, so none of them goes through first-use creation.
func withCertificateKey(t *testing.T, proj *pki.Project) {
	t.Helper()
	pki.NewInternalCA(t, proj)
}

// readyOrder registers on a profile and orders names on a site, passing their HTTP-01
// challenges on Infisical.
func readyOrder(t *testing.T, p acmeProfile, site siteName, names ...string) (*acmeClient, Order) {
	t.Helper()
	c := p.registered(t)
	o := c.NewOrder(t, names...)
	passHTTP01(t, c, site.ControlPlane, o.Authorizations)
	waitOrder(t, c, o.URL, "ready")
	return c, o
}

// cnFor is the common name a subject row asks for: none, or the name itself.
func cnFor(withCommonName bool, name string) string {
	if withCommonName {
		return name
	}
	return ""
}

func TestAcmeExternalCA_Issue(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	for _, subject := range []struct {
		name       string
		commonName bool
	}{{"with a common name", true}, {"without a common name", false}} {
		t.Run("should issue from the upstream CA after answering DNS-01 in Cloudflare "+subject.name, func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			proj := pki.CertManager(t, tn)
			ca, up, dns := pki.NewCloudflareAcmeCA(t, proj)
			p := newAcmeProfileFrom(t, tn, proj, ca, pki.NewPolicy(t, proj, pki.AllowAll(t)), api.SetPkiApplicationAcmeEnrollmentJSONRequestBody{})
			site := siteName{newSite(t, tn)}
			name := site.Name("www")
			c, o := readyOrder(t, p, site, name)

			// Action
			cert := issue(t, c, o, newCSR(t, cnFor(subject.commonName, name), name), upstreamIssuance)

			// Assert
			require.Equal(t, []string{name}, cert.DNSNames)
			dns.ExpectEvent[cloudflare.DNSRecordCreated](t, func(e cloudflare.DNSRecordCreated) bool { return e.Name == "_acme-challenge."+name })
			dns.ExpectEvent[cloudflare.DNSRecordDeleted](t, func(e cloudflare.DNSRecordDeleted) bool { return e.Name == "_acme-challenge."+name })
			issued := up.State(t).Issued
			require.Len(t, issued, 1)
			require.Equal(t, pki.ParseLeaf(t, issued[0].PEM).Raw, cert.Raw)
		})

		t.Run("should issue from the upstream CA after answering DNS-01 in DNS Made Easy "+subject.name, func(t *testing.T) {
			t.Parallel()
			spec.Why(t, `DNS Made Easy record names are relative to the zone, so the DNS-01 record for
				www.<zone> is _acme-challenge.www.`)

			// Setup
			tn := h.NewTenant(t)
			proj := pki.CertManager(t, tn)
			site := siteName{newSite(t, tn)}
			ca, up, dns := dnsMadeEasyCA(t, tn, proj, site.Domain())
			p := newAcmeProfileFrom(t, tn, proj, ca, pki.NewPolicy(t, proj, pki.AllowAll(t)), api.SetPkiApplicationAcmeEnrollmentJSONRequestBody{})
			name := site.Name("www")
			c, o := readyOrder(t, p, site, name)

			// Action
			cert := issue(t, c, o, newCSR(t, cnFor(subject.commonName, name), name), upstreamIssuance)

			// Assert
			require.Equal(t, []string{name}, cert.DNSNames)
			dns.ExpectEvent[dnsmadeeasy.RecordCreated](t, func(e dnsmadeeasy.RecordCreated) bool { return e.Type == "TXT" && e.Name == "_acme-challenge.www" })
			dns.ExpectEvent[dnsmadeeasy.RecordDeleted](t, func(e dnsmadeeasy.RecordDeleted) bool { return e.Type == "TXT" && e.Name == "_acme-challenge.www" })
			issued := up.State(t).Issued
			require.Len(t, issued, 1)
			require.Equal(t, pki.ParseLeaf(t, issued[0].PEM).Raw, cert.Raw)
		})
	}

	t.Run("should issue from the upstream CA after answering DNS-01 in Route 53", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		site := siteName{newSite(t, tn)}
		ca, up, acct := route53CA(t, tn, proj, site.Domain())
		p := newAcmeProfileFrom(t, tn, proj, ca, pki.NewPolicy(t, proj, pki.AllowAll(t)), api.SetPkiApplicationAcmeEnrollmentJSONRequestBody{})
		name := site.Name("www")
		c, o := readyOrder(t, p, site, name)

		// Action
		cert := issue(t, c, o, newCSR(t, name, name), upstreamIssuance)

		// Assert
		require.Equal(t, []string{name}, cert.DNSNames)
		record := "_acme-challenge." + name + "."
		acct.Route53.ExpectEvent[aws.RecordChanged](t, func(e aws.RecordChanged) bool { return e.Name == record && e.Type == "TXT" && e.Action == "UPSERT" })
		acct.Route53.ExpectEvent[aws.RecordChanged](t, func(e aws.RecordChanged) bool { return e.Name == record && e.Type == "TXT" && e.Action == "DELETE" })
		issued := up.State(t).Issued
		require.Len(t, issued, 1)
		require.Equal(t, pki.ParseLeaf(t, issued[0].PEM).Raw, cert.Raw)
	})

	t.Run("should relay every certificate of the upstream CA's chain", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Clients build a path to a trusted root from the intermediates the upstream CA
			issued; keeping only the leaf and the first intermediate leaves them without one.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		p := newAcmeProfileFrom(t, tn, proj, ca, pki.NewPolicy(t, proj, pki.AllowAll(t)), api.SetPkiApplicationAcmeEnrollmentJSONRequestBody{})
		site := siteName{newSite(t, tn)}
		name := site.Name("www")
		c, o := readyOrder(t, p, site, name)

		// Action
		var finalized orderBody
		c.Finalize(t, o.Finalize, newCSR(t, name, name)).Decode(t, http.StatusOK, &finalized)
		valid := waitOrder(t, c, o.URL, "valid", upstreamIssuance)
		got := parseChain(t, c.Certificate(t, valid.Certificate))

		// Assert
		issued := up.State(t).Issued
		require.Len(t, issued, 1)
		want := parseChain(t, issued[0].PEM)
		require.Len(t, want, 3, "the upstream CA issues a leaf, an intermediate and a root")
		require.Len(t, got, len(want), "the profile relays the upstream CA's full chain")
		for i := range want {
			require.Equal(t, want[i].Raw, got[i].Raw, "certificate %d of the chain", i)
		}
	})

	t.Run("should issue from a Google Cloud CA Service pool for the CSR's key", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca := pki.NewGcpCasCA(t, proj, oauth.GCPCaPool{})
		p := newAcmeProfileFrom(t, tn, proj, ca.CA, pki.NewPolicy(t, proj, pki.AllowAll(t)), api.SetPkiApplicationAcmeEnrollmentJSONRequestBody{})
		site := siteName{newSite(t, tn)}
		name := site.Name("www")
		c, o := readyOrder(t, p, site, name)

		// Action
		cert := issue(t, c, o, newCSR(t, name, name), upstreamIssuance)

		// Assert
		require.Equal(t, []string{name}, cert.DNSNames)
		state := ca.GCP.CAService.State(t)
		require.Len(t, state.Creates, 1)
		require.Equal(t, http.StatusOK, state.Creates[0].Status)
		require.Equal(t, []string{name}, state.Creates[0].Config.SubjectConfig.SubjectAltName.DNSNames)
		require.Equal(t, pki.ParseLeaf(t, state.Certificates[state.Creates[0].Certificate].PemCertificate).Raw, cert.Raw)
	})

	t.Run("should refuse a CSR whose names the policy does not allow, before ordering upstream", func(t *testing.T) {
		t.Parallel()
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		withCertificateKey(t, proj)

		rows := []struct {
			name      string
			cn        string
			sans      []string
			emptySANs bool
			allowed   string
			detail    string
		}{
			{"when the common name is not allowed and there are no SANs", "www", nil, true, "cn", "Invalid CSR: common_name value '%s' is not in the allowed values: '%s'."},
			{"when the common name is not allowed beside an allowed SAN", "www", []string{"san"}, false, "cn", "Invalid CSR: common_name value '%s' is not in the allowed values: '%s'."},
			{"when the only SAN is not allowed", "", []string{"www"}, false, "san", "Invalid CSR: dns_name SAN value '%s' is not in the allowed values: '%s'."},
			{"when one SAN is not allowed beside an allowed one", "", []string{"san", "www"}, false, "san", "Invalid CSR: dns_name SAN value '%s' is not in the allowed values: '%s'."},
			{"when the common name is allowed and one SAN is not", "cn", []string{"san", "www"}, false, "san", "Invalid CSR: dns_name SAN value '%s' is not in the allowed values: '%s'."},
		}
		for _, row := range rows {
			t.Run(row.name, func(t *testing.T) {
				t.Parallel()

				// Setup
				site := siteName{newSite(t, tn)}
				policy := pki.NewPolicy(t, proj, allowNames(t, site.Name("cn"), site.Name("san")))
				p := newAcmeProfileFrom(t, tn, proj, ca, policy, api.SetPkiApplicationAcmeEnrollmentJSONRequestBody{})
				c := p.registered(t)
				want := csrSpec{keyType: "RSA-2048", hash: crypto.SHA256, commonName: site.label(row.cn), dnsNames: site.labels(row.sans), emptySANs: row.emptySANs}
				o := c.NewOrder(t, want.names()...)
				passHTTP01(t, c, site.ControlPlane, o.Authorizations)
				waitOrder(t, c, o.URL, "ready")

				// Action
				res := c.Finalize(t, o.Finalize, buildCSR(t, want))

				// Assert
				requireProblem(t, res, http.StatusBadRequest, "badCSR", fmt.Sprintf(row.detail, site.Name("www"), site.Name(row.allowed)))
				require.Empty(t, up.State(t).Orders)
			})
		}
	})

	t.Run("should refuse a CSR whose key or signature algorithm the policy does not allow, before ordering upstream", func(t *testing.T) {
		t.Parallel()
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		withCertificateKey(t, proj)

		rows := []struct {
			allowedKey, allowedSignature, keyType string
			hash                                  crypto.Hash
			detail                                string
		}{
			{"RSA-4096", "SHA512-RSA", "RSA-2048", crypto.SHA512, "Invalid CSR: Key algorithm 'RSA_2048' is not allowed by the policy. Allowed key algorithms: RSA_4096."},
			{"RSA-4096", "SHA512-RSA", "RSA-3072", crypto.SHA512, "Invalid CSR: Key algorithm 'RSA_3072' is not allowed by the policy. Allowed key algorithms: RSA_4096."},
			{"RSA-4096", "ECDSA-SHA512", "ECDSA-P256", crypto.SHA512, "Invalid CSR: Key algorithm 'EC_prime256v1' is not allowed by the policy. Allowed key algorithms: RSA_4096."},
			{"RSA-4096", "ECDSA-SHA512", "ECDSA-P384", crypto.SHA512, "Invalid CSR: Key algorithm 'EC_secp384r1' is not allowed by the policy. Allowed key algorithms: RSA_4096."},
			{"RSA-4096", "ECDSA-SHA512", "ECDSA-P521", crypto.SHA512, "Invalid CSR: Key algorithm 'EC_secp521r1' is not allowed by the policy. Allowed key algorithms: RSA_4096."},
			{"RSA-2048", "SHA512-RSA", "RSA-2048", crypto.SHA384, "Invalid CSR: Signature algorithm 'RSA-SHA384' is not allowed by the policy. Allowed signature algorithms: RSA-SHA512."},
			{"RSA-2048", "SHA512-RSA", "RSA-2048", crypto.SHA256, "Invalid CSR: Signature algorithm 'RSA-SHA256' is not allowed by the policy. Allowed signature algorithms: RSA-SHA512."},
			{"ECDSA-P256", "SHA512-RSA", "ECDSA-P256", crypto.SHA256, "Invalid CSR: Signature algorithm 'ECDSA-SHA256' is not allowed by the policy. Allowed signature algorithms: RSA-SHA512."},
			{"ECDSA-P384", "SHA512-RSA", "ECDSA-P384", crypto.SHA256, "Invalid CSR: Signature algorithm 'ECDSA-SHA256' is not allowed by the policy. Allowed signature algorithms: RSA-SHA512."},
			{"ECDSA-P521", "SHA512-RSA", "ECDSA-P521", crypto.SHA256, "Invalid CSR: Signature algorithm 'ECDSA-SHA256' is not allowed by the policy. Allowed signature algorithms: RSA-SHA512."},
			{"RSA-2048", "SHA512-RSA", "RSA-4096", crypto.SHA256, "Invalid CSR: Signature algorithm 'RSA-SHA256' is not allowed by the policy. Allowed signature algorithms: RSA-SHA512; Key algorithm 'RSA_4096' is not allowed by the policy. Allowed key algorithms: RSA_2048."},
		}
		for _, row := range rows {
			t.Run(row.keyType+" "+row.hash.String()+" against "+row.allowedKey+" "+row.allowedSignature, func(t *testing.T) {
				t.Parallel()

				// Setup
				body := pki.AllowAll(t)
				body.Algorithms.Signature = &[]api.CreateCertificatePolicyJSONBodyAlgorithmsSignature{api.CreateCertificatePolicyJSONBodyAlgorithmsSignature(row.allowedSignature)}
				body.Algorithms.KeyAlgorithm = &[]api.CreateCertificatePolicyJSONBodyAlgorithmsKeyAlgorithm{api.CreateCertificatePolicyJSONBodyAlgorithmsKeyAlgorithm(row.allowedKey)}
				p := newAcmeProfileFrom(t, tn, proj, ca, pki.NewPolicy(t, proj, body), api.SetPkiApplicationAcmeEnrollmentJSONRequestBody{})
				site := siteName{newSite(t, tn)}
				c, o := readyOrder(t, p, site, site.Name("www"))

				// Action
				res := c.Finalize(t, o.Finalize, buildCSR(t, csrSpec{keyType: row.keyType, hash: row.hash, dnsNames: []string{site.Name("www")}}))

				// Assert
				requireProblem(t, res, http.StatusBadRequest, "badCSR", row.detail)
				require.Empty(t, up.State(t).Orders)
			})
		}
	})
}

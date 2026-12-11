package certificates_test

import (
	"crypto/x509"
	"crypto/x509/pkix"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

// allowSANs narrows AllowAll's DNS names to the allowed patterns.
func allowSANs(t *testing.T, allowed ...string) api.CreateCertificatePolicyJSONRequestBody {
	t.Helper()
	body := pki.AllowAll(t)
	(*body.Sans)[0].Allowed = &allowed
	return body
}

// allowCommonNames narrows AllowAll's common names to the allowed patterns.
func allowCommonNames(t *testing.T, allowed ...string) api.CreateCertificatePolicyJSONRequestBody {
	t.Helper()
	body := pki.AllowAll(t)
	var cn api.CreateCertificatePolicyJSONBody_Subject_Item
	require.NoError(t, cn.FromCreateCertificatePolicyJSONBodySubject0(api.CreateCertificatePolicyJSONBodySubject0{
		Type:    api.CreateCertificatePolicyJSONBodySubject0TypeCommonName,
		Allowed: &allowed,
	}))
	body.Subject = &[]api.CreateCertificatePolicyJSONBody_Subject_Item{cn}
	return body
}

// allowIPsExcept adds to AllowAll an IP address SAN rule allowing any address but the
// denied patterns.
func allowIPsExcept(t *testing.T, denied ...string) api.CreateCertificatePolicyJSONRequestBody {
	t.Helper()
	body := pki.AllowAll(t)
	ip := (*body.Sans)[0]
	ip.Type = api.CreateCertificatePolicyJSONBodySansTypeIpAddress
	ip.Allowed = &[]string{"*"}
	ip.Denied = &denied
	*body.Sans = append(*body.Sans, ip)
	return body
}

// requireRefused checks the operator's request was refused with the message and
// that the profile issued nothing.
func requireRefused(t *testing.T, g *pki.Graph, res *api.CreateCertificateResponse, message string) {
	t.Helper()
	require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
	require.Equal(t, message, apierr.Message(res.Body))
	require.Zero(t, pki.Requests(t, g.Project, g.Profile))
}

func TestCertificate_Policy(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a DNS name outside the allowed pattern, naming it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := pki.NewGraph(t, tn, pki.WithPolicy(allowSANs(t, "*.allowed.test")))
		body := withSAN(pki.ServerCertificate(id.Short()+".allowed.test"), "x.denied.test")

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, body)

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: dns_name SAN value 'x.denied.test' does not match allowed patterns: '*.allowed.test'.")
	})

	t.Run("should refuse a denied DNS name even when an allowed pattern matches it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := allowSANs(t, "*.allowed.test")
		(*policy.Sans)[0].Denied = &[]string{"bad.allowed.test"}
		g := pki.NewGraph(t, tn, pki.WithPolicy(policy))
		body := withSAN(pki.ServerCertificate(id.Short()+".allowed.test"), "bad.allowed.test")

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, body)

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: dns_name SAN 'bad.allowed.test' matches the denied pattern 'bad.allowed.test'. Remove it from the request, or from the profile's default SANs if a default added it.")
	})

	t.Run("should refuse a request missing a required DNS name, naming it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := pki.AllowAll(t)
		(*policy.Sans)[0].Required = &[]string{"required.test"}
		g := pki.NewGraph(t, tn, pki.WithPolicy(policy))

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, pki.ServerCertificate(id.Short()+".other.test"))

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: The request has no dns_name SAN matching the required pattern 'required.test'. Add one to the request.")
	})

	t.Run("should refuse an extended key usage the policy does not allow", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := pki.AllowAll(t)
		policy.ExtendedKeyUsages.Allowed = &[]api.CreateCertificatePolicyJSONBodyExtendedKeyUsagesAllowed{api.CreateCertificatePolicyJSONBodyExtendedKeyUsagesAllowedServerAuth}
		g := pki.NewGraph(t, tn, pki.WithPolicy(policy))
		body := pki.ServerCertificate(id.Short() + ".eku.test")
		body.Attributes.ExtendedKeyUsages = &[]api.CreateCertificateJSONBodyAttributesExtendedKeyUsages{api.CreateCertificateJSONBodyAttributesExtendedKeyUsagesClientAuth}

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, body)

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: The request includes extended key usages the policy does not allow: client_auth. Allowed extended key usages: server_auth.")
	})

	t.Run("should refuse a TTL above the policy's maximum", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := pki.AllowAll(t)
		policy.Validity.Max = new("30d")
		g := pki.NewGraph(t, tn, pki.WithPolicy(policy))
		body := pki.ServerCertificate(id.Short() + ".ttl.test")
		body.Attributes.Ttl = new("90d")

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, body)

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: Requested validity '90d' exceeds the policy's maximum of '30d'. Request a TTL of 30d or less.")
	})

	t.Run("should refuse a key algorithm the policy does not allow", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := pki.AllowAll(t)
		policy.Algorithms.KeyAlgorithm = &[]api.CreateCertificatePolicyJSONBodyAlgorithmsKeyAlgorithm{"ECDSA-P256"}
		g := pki.NewGraph(t, tn, pki.WithPolicy(policy))

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, pki.ServerCertificate(id.Short()+".key.test"))

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: Key algorithm 'RSA_2048' is not allowed by the policy. Allowed key algorithms: EC_prime256v1.")
	})

	t.Run("should refuse an organization the policy does not allow", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := pki.AllowAll(t)
		var org api.CreateCertificatePolicyJSONBody_Subject_Item
		require.NoError(t, org.FromCreateCertificatePolicyJSONBodySubject0(api.CreateCertificatePolicyJSONBodySubject0{
			Type:    api.CreateCertificatePolicyJSONBodySubject0TypeOrganization,
			Allowed: &[]string{"Allowed Org"},
		}))
		*policy.Subject = append(*policy.Subject, org)
		g := pki.NewGraph(t, tn, pki.WithPolicy(policy))
		body := pki.ServerCertificate(id.Short() + ".org.test")
		body.Attributes.Organization = new("Other Org")

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, body)

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: organization value 'Other Org' is not in the allowed values: 'Allowed Org'.")
	})

	t.Run("should list every violation in one message when a request breaks several rules", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := allowSANs(t, "*.allowed.test")
		policy.Algorithms.KeyAlgorithm = &[]api.CreateCertificatePolicyJSONBodyAlgorithmsKeyAlgorithm{"ECDSA-P256"}
		policy.Validity.Max = new("30d")
		g := pki.NewGraph(t, tn, pki.WithPolicy(policy))
		body := withSAN(pki.ServerCertificate(id.Short()+".allowed.test"), "x.denied.test")
		body.Attributes.Ttl = new("90d")

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, body)

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: "+
			"dns_name SAN value 'x.denied.test' does not match allowed patterns: '*.allowed.test'; "+
			"Key algorithm 'RSA_2048' is not allowed by the policy. Allowed key algorithms: EC_prime256v1; "+
			"Requested validity '90d' exceeds the policy's maximum of '30d'. Request a TTL of 30d or less.")
	})

	t.Run("should refuse an ECDSA CSR when the policy does not allow the algorithm the RSA CA signs it with", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		policy := pki.AllowAll(t)
		policy.Algorithms.Signature = &[]api.CreateCertificatePolicyJSONBodyAlgorithmsSignature{"SHA384-RSA"}
		g := pki.NewGraph(t, tn, pki.WithPolicy(policy))
		csr := newECDSACSR(t, id.Short()+".csr.test")

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, csrRequest(csr))

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: Signature algorithm 'RSA-SHA256' is not allowed by the policy. Allowed signature algorithms: RSA-SHA384.")
	})

	t.Run("should refuse a CSR naming a DNS name outside the allowed pattern", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := pki.NewGraph(t, tn, pki.WithPolicy(allowSANs(t, "*.allowed.test")))
		csr, _ := newCSR(t, "", "x.denied.test")

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, csrRequest(csr))

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: dns_name SAN value 'x.denied.test' does not match allowed patterns: '*.allowed.test'.")
	})
	t.Run("should refuse a common name whose signed form the policy does not allow, naming that form", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The CA reads the quotes as DN syntax and signs only what they enclose, so the
			certificate would name admin.example.test, which workload-* does not allow.`)

		// Setup
		tn := h.NewTenant(t)
		g := pki.NewGraph(t, tn, pki.WithPolicy(allowCommonNames(t, "workload-*")))
		body := pki.ServerCertificate(id.Short() + ".quoted.test")
		body.Attributes.CommonName = new(`workload-"admin.example.test"`)

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, body)

		// Assert
		requireRefused(t, g, res, `Certificate request does not meet the certificate policy: common_name value 'workload-"admin.example.test"' (signed as 'admin.example.test') does not match allowed patterns: 'workload-*'.`)
	})

	t.Run("should refuse a CSR whose subject repeats CN with a value the policy does not allow", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "The request is read from the last CN, but the certificate carries every one of them.")

		// Setup
		tn := h.NewTenant(t)
		g := pki.NewGraph(t, tn, pki.WithPolicy(allowCommonNames(t, "api.example.test")))
		csr, _ := newCSRFrom(t, x509.CertificateRequest{
			Subject:  pkix.Name{ExtraNames: pki.CommonNames("*.example.test", "api.example.test")},
			DNSNames: []string{"api.example.test"},
		})

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, csrRequest(csr))

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: common_name value '*.example.test' is not in the allowed values: 'api.example.test'.")
	})

	t.Run("should refuse an IPv6 address matching a denied wildcard pattern", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := pki.NewGraph(t, tn, pki.WithPolicy(allowIPsExcept(t, "fd00:*")))
		body := withAltName(pki.ServerCertificate(id.Short()+".ipv6.test"), api.CreateCertificateJSONBodyAttributesAltNamesTypeIpAddress, "fd00::1")

		// Action
		res := pki.Request(t, g.Operator, g.App, g.Profile, body)

		// Assert
		requireRefused(t, g, res, "Certificate request does not meet the certificate policy: ip_address SAN 'fd00::1' matches the denied pattern 'fd00:*'. Remove it from the request, or from the profile's default SANs if a default added it.")
	})
}

package aws_test

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/stretchr/testify/require"
	"github.com/youmark/pkcs8"
)

func (a *account) acm(t *testing.T, action string, in any) (int, map[string]any) {
	t.Helper()
	return a.json1(t, aws.ACM.Host(), "acm", "CertificateManager."+action, in)
}

func (a *account) pca(t *testing.T, action string, in any) (int, map[string]any) {
	t.Helper()
	return a.json1(t, aws.ACMPCA.Host(), "acm-pca", "ACMPrivateCA."+action, in)
}

func (a *account) elb(t *testing.T, form url.Values) (int, string) {
	t.Helper()
	form.Set("Version", "2015-12-01")
	return a.query(t, aws.ELB.Host(), "elasticloadbalancing", form)
}

func (a *account) route53(t *testing.T, method, path, body string) (int, string) {
	t.Helper()
	status, raw := a.sendAt(t, method, path, aws.Route53.Host(), "route53", "us-east-1",
		map[string]string{"Content-Type": "application/xml"}, []byte(body))
	return status, string(raw)
}

// selfSigned is a certificate and key from outside AWS, as Infisical imports them.
func selfSigned(t *testing.T, name string) (certPEM, keyPEM string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: name}, DNSNames: []string{name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, key.Public(), key)
	require.NoError(t, err)
	kder, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: kder}))
}

func change(action, name, typ, value string) string {
	return `<?xml version="1.0" encoding="UTF-8"?><ChangeResourceRecordSetsRequest xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ChangeBatch><Changes><Change><Action>` +
		action + `</Action><ResourceRecordSet><Name>` + name + `</Name><Type>` + typ + `</Type><TTL>30</TTL><ResourceRecords><ResourceRecord><Value>` +
		value + `</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></Change></Changes></ChangeBatch></ChangeResourceRecordSetsRequest>`
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func TestAWSFake_CertificateManager(t *testing.T) {
	r := newRig(t)

	t.Run("should keep the ARN and replace the body when a certificate is reimported", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cert, key := selfSigned(t, "one.test")
		status, out := a.acm(t, "ImportCertificate", map[string]any{"Certificate": b64(cert), "PrivateKey": b64(key),
			"Tags": []map[string]string{{"Key": "owner", "Value": "infisical"}}})
		require.Equal(t, http.StatusOK, status, out)
		arn := out["CertificateArn"].(string)
		require.Regexp(t, `^arn:aws:acm:us-east-1:\d{12}:certificate/[a-f0-9-]{36}$`, arn)

		// Action
		cert2, key2 := selfSigned(t, "one.test")
		status, out = a.acm(t, "ImportCertificate", map[string]any{"CertificateArn": arn, "Certificate": b64(cert2), "PrivateKey": b64(key2)})
		require.Equal(t, http.StatusOK, status, out)

		// Assert
		got := cp.Certificates(t)[arn]
		require.Equal(t, cert2, got.Certificate)
		require.Equal(t, 2, got.Imports)
		require.Equal(t, "infisical", got.Tags["owner"])
		cp.ACM.ExpectEvent[aws.CertificateImported](t, func(e aws.CertificateImported) bool { return e.ARN == arn && e.Reimported })
	})

	t.Run("should refuse a private key that does not match the certificate", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cert, _ := selfSigned(t, "two.test")
		_, other := selfSigned(t, "two.test")

		// Action
		status, out := a.acm(t, "ImportCertificate", map[string]any{"Certificate": b64(cert), "PrivateKey": b64(other)})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "ValidationException", out["__type"])
	})

	t.Run("should list only issued certificates of the requested key types, a page at a time", func(t *testing.T) {
		// Setup
		a := r.account(t)
		for _, n := range []string{"a.test", "b.test", "c.test"} {
			cert, key := selfSigned(t, n)
			status, _ := a.acm(t, "ImportCertificate", map[string]any{"Certificate": b64(cert), "PrivateKey": b64(key)})
			require.Equal(t, http.StatusOK, status)
		}
		_, defaults := a.acm(t, "ListCertificates", map[string]any{})
		require.Empty(t, defaults["CertificateSummaryList"], "EC keys are left out unless asked for")

		// Action
		var seen []any
		token := ""
		for {
			in := map[string]any{"MaxItems": 2, "CertificateStatuses": []string{"ISSUED"}, "Includes": map[string]any{"keyTypes": []string{"EC_prime256v1"}}}
			if token != "" {
				in["NextToken"] = token
			}
			status, out := a.acm(t, "ListCertificates", in)
			require.Equal(t, http.StatusOK, status, out)
			seen = append(seen, out["CertificateSummaryList"].([]any)...)
			next, ok := out["NextToken"].(string)
			if !ok {
				break
			}
			token = next
		}

		// Assert
		require.Len(t, seen, 3)
	})

	t.Run("should issue a requested certificate at once and export its key under the passphrase once Route 53 serves its validation CNAME", func(t *testing.T) {
		// Setup
		a := r.account(t)
		status, out := a.acm(t, "RequestCertificate", map[string]any{"DomainName": "www.issued.test", "ValidationMethod": "DNS",
			"IdempotencyToken": "tok1", "Options": map[string]string{"Export": "ENABLED"}})
		require.Equal(t, http.StatusOK, status, out)
		arn := out["CertificateArn"].(string)

		_, again := a.acm(t, "RequestCertificate", map[string]any{"DomainName": "www.issued.test", "IdempotencyToken": "tok1"})
		require.Equal(t, arn, again["CertificateArn"])

		_, described := a.acm(t, "DescribeCertificate", map[string]any{"CertificateArn": arn})
		detail := described["Certificate"].(map[string]any)
		require.Equal(t, "ISSUED", detail["Status"])
		record := detail["DomainValidationOptions"].([]any)[0].(map[string]any)["ResourceRecord"].(map[string]any)
		require.Equal(t, "CNAME", record["Type"])
		require.True(t, strings.HasSuffix(record["Name"].(string), ".www.issued.test."))

		status, refused := a.acm(t, "ExportCertificate", map[string]any{"CertificateArn": arn, "Passphrase": b64("correct horse")})
		require.Equal(t, http.StatusBadRequest, status, "export should wait for the validation CNAME")
		require.Equal(t, "RequestInProgressException", refused["__type"])

		// Action
		a.cp(t).Seed(t, aws.SeedHostedZone("ZI", "issued.test"))
		status, raw := a.route53(t, http.MethodPost, "/2013-04-01/hostedzone/ZI/rrset", change("UPSERT", record["Name"].(string), "CNAME", record["Value"].(string)))
		require.Equal(t, http.StatusOK, status, raw)

		// Assert
		status, exported := a.acm(t, "ExportCertificate", map[string]any{"CertificateArn": arn, "Passphrase": b64("correct horse")})
		require.Equal(t, http.StatusOK, status, exported)
		leaf, err := x509ParsePEM(exported["Certificate"].(string))
		require.NoError(t, err)
		key := decryptPKCS8(t, exported["PrivateKey"].(string), "correct horse")
		require.True(t, leaf.PublicKey.(interface{ Equal(crypto.PublicKey) bool }).Equal(key.Public()))
		require.WithinDuration(t, time.Now().Add(aws.AmazonIssuedValidityDays*24*time.Hour), leaf.NotAfter, 5*time.Minute)

		a.cp(t).Seed(t, aws.SeedHostedZone("ZI", "issued.test"))
		status, refused = a.acm(t, "ExportCertificate", map[string]any{"CertificateArn": arn, "Passphrase": b64("correct horse")})
		require.Equal(t, http.StatusBadRequest, status, "export should stop once a reseed removes the validation CNAME")
		require.Equal(t, "RequestInProgressException", refused["__type"])
	})

	t.Run("should keep serving one account's validation CNAME when another account changes a TXT record under the same name", func(t *testing.T) {
		// Setup
		a, other := r.account(t), r.account(t)
		_, out := a.acm(t, "RequestCertificate", map[string]any{"DomainName": "www.shared.test", "ValidationMethod": "DNS",
			"Options": map[string]string{"Export": "ENABLED"}})
		arn := out["CertificateArn"].(string)
		_, described := a.acm(t, "DescribeCertificate", map[string]any{"CertificateArn": arn})
		record := described["Certificate"].(map[string]any)["DomainValidationOptions"].([]any)[0].(map[string]any)["ResourceRecord"].(map[string]any)

		a.cp(t).Seed(t, aws.SeedHostedZone("ZS", "shared.test"))
		status, raw := a.route53(t, http.MethodPost, "/2013-04-01/hostedzone/ZS/rrset", change("UPSERT", record["Name"].(string), "CNAME", record["Value"].(string)))
		require.Equal(t, http.StatusOK, status, raw)

		// Action
		other.cp(t).Seed(t, aws.SeedHostedZone("ZS", "shared.test"))
		status, raw = other.route53(t, http.MethodPost, "/2013-04-01/hostedzone/ZS/rrset", change("UPSERT", record["Name"].(string), "TXT", `"unrelated"`))
		require.Equal(t, http.StatusOK, status, raw)

		// Assert
		status, exported := a.acm(t, "ExportCertificate", map[string]any{"CertificateArn": arn, "Passphrase": b64("correct horse")})
		require.Equal(t, http.StatusOK, status, exported)
	})

	t.Run("should hold a requested certificate in PENDING_VALIDATION and refuse its export until validation is released", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.HoldACMValidation(), aws.SeedHostedZone("ZH", "held.test"))
		_, out := a.acm(t, "RequestCertificate", map[string]any{"DomainName": "www.held.test", "ValidationMethod": "DNS",
			"Options": map[string]string{"Export": "ENABLED"}})
		arn := out["CertificateArn"].(string)
		_, described := a.acm(t, "DescribeCertificate", map[string]any{"CertificateArn": arn})
		detail := described["Certificate"].(map[string]any)
		require.Equal(t, "PENDING_VALIDATION", detail["Status"])
		require.NotContains(t, detail, "Serial")
		dvo := detail["DomainValidationOptions"].([]any)[0].(map[string]any)
		require.Equal(t, "PENDING_VALIDATION", dvo["ValidationStatus"])
		record := dvo["ResourceRecord"].(map[string]any)
		status, raw := a.route53(t, http.MethodPost, "/2013-04-01/hostedzone/ZH/rrset", change("UPSERT", record["Name"].(string), "CNAME", record["Value"].(string)))
		require.Equal(t, http.StatusOK, status, raw)
		cp.ACM.ExpectEvent[aws.CertificateDescribed](t, func(e aws.CertificateDescribed) bool {
			return e.ARN == arn && e.Status == "PENDING_VALIDATION"
		})
		status, refused := a.acm(t, "ExportCertificate", map[string]any{"CertificateArn": arn, "Passphrase": b64("correct horse")})
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "RequestInProgressException", refused["__type"])

		// Action
		cp.Seed(t, aws.ReleaseACMValidation())

		// Assert
		_, described = a.acm(t, "DescribeCertificate", map[string]any{"CertificateArn": arn})
		require.Equal(t, "ISSUED", described["Certificate"].(map[string]any)["Status"])
		status, exported := a.acm(t, "ExportCertificate", map[string]any{"CertificateArn": arn, "Passphrase": b64("correct horse")})
		require.Equal(t, http.StatusOK, status, exported)
		require.Equal(t, cp.Certificates(t)[arn].Certificate, exported["Certificate"])
		cp.ACM.ExpectEvent[aws.CertificateIssued](t, func(e aws.CertificateIssued) bool { return e.ARN == arn })
	})

	t.Run("should issue only the next requested certificate for the seeded validity", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.ShortLivedNextACMCertificate(5))

		// Action
		_, short := a.acm(t, "RequestCertificate", map[string]any{"DomainName": "short.validity.test", "Options": map[string]string{"Export": "ENABLED"}})
		_, usual := a.acm(t, "RequestCertificate", map[string]any{"DomainName": "usual.validity.test", "Options": map[string]string{"Export": "ENABLED"}})

		// Assert
		certs := cp.Certificates(t)
		require.WithinDuration(t, time.Now().Add(5*24*time.Hour), certs[short["CertificateArn"].(string)].NotAfter, 5*time.Minute)
		require.WithinDuration(t, time.Now().Add(aws.AmazonIssuedValidityDays*24*time.Hour), certs[usual["CertificateArn"].(string)].NotAfter, 5*time.Minute)
	})

	t.Run("should refuse to export an imported certificate", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cert, key := selfSigned(t, "imported.test")
		_, out := a.acm(t, "ImportCertificate", map[string]any{"Certificate": b64(cert), "PrivateKey": b64(key)})

		// Action
		status, exported := a.acm(t, "ExportCertificate", map[string]any{"CertificateArn": out["CertificateArn"], "Passphrase": b64("pass")})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "ValidationException", exported["__type"])
	})

	t.Run("should answer AccessDenied for an action the policy denies", func(t *testing.T) {
		// Setup
		a := r.account(t)
		a.cp(t).Seed(t, aws.Deny(aws.ACM, "ImportCertificate"))
		cert, key := selfSigned(t, "denied.test")

		// Action
		status, out := a.acm(t, "ImportCertificate", map[string]any{"Certificate": b64(cert), "PrivateKey": b64(key)})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "AccessDeniedException", out["__type"])
	})

	t.Run("should delete a certificate and its tags with it", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.SeedACMCertificate("seeded.test"))
		var arn string
		for k := range cp.Certificates(t) {
			arn = k
		}

		// Action
		status, _ := a.acm(t, "DeleteCertificate", map[string]any{"CertificateArn": arn})

		// Assert
		require.Equal(t, http.StatusOK, status)
		require.Empty(t, cp.Certificates(t))
		status, out := a.acm(t, "DescribeCertificate", map[string]any{"CertificateArn": arn})
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "ResourceNotFoundException", out["__type"])
	})
}

func x509ParsePEM(p string) (*x509.Certificate, error) {
	block, _ := pem.Decode([]byte(p))
	return x509.ParseCertificate(block.Bytes)
}

func decryptPKCS8(t *testing.T, p, passphrase string) crypto.Signer {
	t.Helper()
	block, _ := pem.Decode([]byte(p))
	require.Equal(t, "ENCRYPTED PRIVATE KEY", block.Type)
	key, err := pkcs8.ParsePKCS8PrivateKey(block.Bytes, []byte(passphrase))
	require.NoError(t, err)
	return key.(crypto.Signer)
}

func TestAWSFake_PrivateCA(t *testing.T) {
	r := newRig(t)

	t.Run("should sign a CSR with the CA's key under the passthrough subject", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		arn := aws.PrivateCAARN(a.id)
		cp.Seed(t, aws.SeedPrivateCA(arn, "ACTIVE"))

		_, described := a.pca(t, "DescribeCertificateAuthority", map[string]any{"CertificateAuthorityArn": arn})
		require.Equal(t, "ACTIVE", described["CertificateAuthority"].(map[string]any)["Status"])

		body := pcaIssue(t, arn, 10)
		body["TemplateArn"] = "arn:aws:acm-pca:::template/BlankEndEntityCertificate_APICSRPassthrough/V1"
		body["ApiPassthrough"] = map[string]any{"Subject": map[string]string{"CommonName": "svc.pca.test"},
			"Extensions": map[string]any{"SubjectAlternativeNames": []map[string]string{{"DnsName": "svc.pca.test"}}}}

		// Action
		status, issued := a.pca(t, "IssueCertificate", body)

		// Assert
		require.Equal(t, http.StatusOK, status, issued)

		status, got := a.pca(t, "GetCertificate", map[string]any{"CertificateAuthorityArn": arn, "CertificateArn": issued["CertificateArn"]})
		require.Equal(t, http.StatusOK, status, got)
		leaf, err := x509ParsePEM(got["Certificate"].(string))
		require.NoError(t, err)
		root, err := x509ParsePEM(got["CertificateChain"].(string))
		require.NoError(t, err)
		require.NoError(t, leaf.CheckSignatureFrom(root))
		require.Equal(t, "svc.pca.test", leaf.Subject.CommonName)
		require.Equal(t, []string{"svc.pca.test"}, leaf.DNSNames)
		cp.ACMPCA.ExpectEvent[aws.PrivateCertificateIssued](t, nil)
	})

	t.Run("should answer RequestInProgressException for a held certificate until it is released", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		arn := aws.PrivateCAARN(a.id)
		cp.Seed(t, aws.SeedPrivateCA(arn, "ACTIVE"), aws.HoldPrivateCertificates())
		status, issued := a.pca(t, "IssueCertificate", pcaIssue(t, arn, 10))
		require.Equal(t, http.StatusOK, status, issued)
		certARN := issued["CertificateArn"].(string)
		status, refused := a.pca(t, "GetCertificate", map[string]any{"CertificateAuthorityArn": arn, "CertificateArn": certARN})
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "RequestInProgressException", refused["__type"])
		cp.ACMPCA.ExpectEvent[aws.PrivateCertificateFetched](t, func(e aws.PrivateCertificateFetched) bool {
			return e.CertificateArn == certARN && e.InProgress
		})

		// Action
		cp.Seed(t, aws.ReleasePrivateCertificates())

		// Assert
		status, got := a.pca(t, "GetCertificate", map[string]any{"CertificateAuthorityArn": arn, "CertificateArn": certARN})
		require.Equal(t, http.StatusOK, status, got)
		require.Equal(t, cp.ACMPCA.State(t).Authorities[arn].Issued[certARN].Certificate, got["Certificate"])
	})

	t.Run("should issue only the next certificate for the seeded validity whatever was asked", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		arn := aws.PrivateCAARN(a.id)
		cp.Seed(t, aws.SeedPrivateCA(arn, "ACTIVE"), aws.ShortLivedNextPrivateCertificate(5))

		// Action
		_, short := a.pca(t, "IssueCertificate", pcaIssue(t, arn, 30))
		_, usual := a.pca(t, "IssueCertificate", pcaIssue(t, arn, 30))

		// Assert
		issued := cp.ACMPCA.State(t).Authorities[arn].Issued
		shortLeaf, err := x509ParsePEM(issued[short["CertificateArn"].(string)].Certificate)
		require.NoError(t, err)
		require.WithinDuration(t, time.Now().Add(5*24*time.Hour), shortLeaf.NotAfter, 5*time.Minute)
		usualLeaf, err := x509ParsePEM(issued[usual["CertificateArn"].(string)].Certificate)
		require.NoError(t, err)
		require.WithinDuration(t, time.Now().Add(30*24*time.Hour), usualLeaf.NotAfter, 5*time.Minute)
	})

	t.Run("should refuse to issue from a CA that is not active", func(t *testing.T) {
		// Setup
		a := r.account(t)
		arn := aws.PrivateCAARN(a.id)
		a.cp(t).Seed(t, aws.SeedPrivateCA(arn, "DISABLED"))

		// Action
		status, out := a.pca(t, "IssueCertificate", map[string]any{"CertificateAuthorityArn": arn, "Csr": b64("x"),
			"SigningAlgorithm": "SHA256WITHRSA", "Validity": map[string]any{"Type": "DAYS", "Value": 1}})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "InvalidStateException", out["__type"])
	})
}

// pcaIssue is an IssueCertificate body for a fresh P-256 CSR naming csr.pca.test, valid
// for days.
func pcaIssue(t *testing.T, arn string, days int) map[string]any {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	csrDER, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "csr.pca.test"}}, key)
	require.NoError(t, err)
	return map[string]any{
		"CertificateAuthorityArn": arn, "SigningAlgorithm": "SHA256WITHRSA",
		"Csr":         base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: csrDER})),
		"TemplateArn": "arn:aws:acm-pca:::template/EndEntityCertificate/V1",
		"Validity":    map[string]any{"Type": "DAYS", "Value": days},
	}
}

func TestAWSFake_LoadBalancing(t *testing.T) {
	r := newRig(t)

	t.Run("should add a certificate to a listener's list and keep the default", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.SeedListener("listener-1", "lb-1", 443, "arn:default"))

		// Action
		status, raw := a.elb(t, url.Values{"Action": {"AddListenerCertificates"}, "ListenerArn": {"listener-1"}, "Certificates.member.1.CertificateArn": {"arn:extra"}})

		// Assert
		require.Equal(t, http.StatusOK, status, raw)
		status, raw = a.elb(t, url.Values{"Action": {"DescribeListenerCertificates"}, "ListenerArn": {"listener-1"}})
		require.Equal(t, http.StatusOK, status, raw)
		require.Contains(t, raw, "<CertificateArn>arn:extra</CertificateArn><IsDefault>false</IsDefault>")
		require.Equal(t, "arn:default", cp.ELB.State(t).Listeners["listener-1"].DefaultCertificate)
		cp.ELB.ExpectEvent[aws.ListenerCertificateAdded](t, func(e aws.ListenerCertificateAdded) bool { return e.CertificateArn == "arn:extra" })
	})

	t.Run("should answer ListenerNotFound for a listener the account does not have", func(t *testing.T) {
		// Setup
		a := r.account(t)

		// Action
		status, raw := a.elb(t, url.Values{"Action": {"DescribeListenerCertificates"}, "ListenerArn": {"nope"}})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "ListenerNotFound", errorCode(t, raw))
	})

	t.Run("should remove a certificate from a listener's list and keep the default", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.SeedListener("listener-1", "lb-1", 443, "arn:default"))
		status, raw := a.elb(t, url.Values{"Action": {"AddListenerCertificates"}, "ListenerArn": {"listener-1"}, "Certificates.member.1.CertificateArn": {"arn:extra"}})
		require.Equal(t, http.StatusOK, status, raw)

		// Action
		status, raw = a.elb(t, url.Values{"Action": {"RemoveListenerCertificates"}, "ListenerArn": {"listener-1"}, "Certificates.member.1.CertificateArn": {"arn:extra"}})

		// Assert
		require.Equal(t, http.StatusOK, status, raw)
		listener := cp.ELB.State(t).Listeners["listener-1"]
		require.Empty(t, listener.Certificates)
		require.Equal(t, "arn:default", listener.DefaultCertificate)
		cp.ELB.ExpectEvent[aws.ListenerCertificateRemoved](t, func(e aws.ListenerCertificateRemoved) bool { return e.CertificateArn == "arn:extra" })
	})

	t.Run("should refuse to remove a listener's default certificate", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.SeedListener("listener-1", "lb-1", 443, "arn:default"))

		// Action
		status, raw := a.elb(t, url.Values{"Action": {"RemoveListenerCertificates"}, "ListenerArn": {"listener-1"}, "Certificates.member.1.CertificateArn": {"arn:default"}})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "OperationNotPermitted", errorCode(t, raw))
		require.Equal(t, "arn:default", cp.ELB.State(t).Listeners["listener-1"].DefaultCertificate)
	})
}

func TestAWSFake_Route53(t *testing.T) {
	r := newRig(t)

	t.Run("should hold a TXT record upserted in the zone until it is deleted", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.SeedHostedZone("Z1", "zone.test"))

		status, raw := a.route53(t, http.MethodGet, "/2013-04-01/hostedzone/Z1", "")
		require.Equal(t, http.StatusOK, status, raw)
		require.Contains(t, raw, "<Name>zone.test.</Name>")

		// Action
		status, raw = a.route53(t, http.MethodPost, "/2013-04-01/hostedzone/Z1/rrset", change("UPSERT", "_acme-challenge.www.zone.test", "TXT", `"token"`))

		// Assert
		require.Equal(t, http.StatusOK, status, raw)
		require.Contains(t, raw, "<Status>INSYNC</Status>")
		require.Equal(t, []*aws.RecordSet{{Name: "_acme-challenge.www.zone.test.", Type: "TXT", TTL: 30, Values: []string{`"token"`}}}, cp.Route53.State(t).Zones["Z1"].Records)

		status, raw = a.route53(t, http.MethodPost, "/2013-04-01/hostedzone/Z1/rrset", change("DELETE", "_acme-challenge.www.zone.test", "TXT", `"token"`))
		require.Equal(t, http.StatusOK, status, raw)
		require.Empty(t, cp.Route53.State(t).Zones["Z1"].Records)
		cp.Route53.ExpectEvent[aws.RecordChanged](t, func(e aws.RecordChanged) bool { return e.Action == "DELETE" })
	})

	t.Run("should refuse an unquoted TXT value and a name outside the zone", func(t *testing.T) {
		// Setup
		a := r.account(t)
		a.cp(t).Seed(t, aws.SeedHostedZone("Z2", "zone2.test"))

		// Action
		status, raw := a.route53(t, http.MethodPost, "/2013-04-01/hostedzone/Z2/rrset", change("UPSERT", "x.zone2.test", "TXT", "bare"))

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "InvalidChangeBatch", errorCode(t, raw))
		status, raw = a.route53(t, http.MethodPost, "/2013-04-01/hostedzone/Z2/rrset", change("UPSERT", "x.other.test", "CNAME", "y.test"))
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "InvalidChangeBatch", errorCode(t, raw))
	})

	t.Run("should answer NoSuchHostedZone for a zone the account does not have", func(t *testing.T) {
		// Setup
		a := r.account(t)

		// Action
		status, raw := a.route53(t, http.MethodGet, "/2013-04-01/hostedzone/ZNONE", "")

		// Assert
		require.Equal(t, http.StatusNotFound, status)
		require.Equal(t, "NoSuchHostedZone", errorCode(t, raw))
	})
}

func (a *account) acmIn(t *testing.T, region, action string, in any) (int, map[string]any) {
	t.Helper()
	body, err := json.Marshal(in)
	require.NoError(t, err)
	status, raw := a.send(t, aws.ACMIn(region).Host(), "acm", region, map[string]string{
		"Content-Type": "application/x-amz-json-1.1",
		"X-Amz-Target": "CertificateManager." + action,
	}, body)
	var out map[string]any
	require.NoErrorf(t, json.Unmarshal(raw, &out), "%s", raw)
	return status, out
}

// listAll pages through ListCertificates in region and returns the ARNs listed.
func (a *account) listAll(t *testing.T, region string, in map[string]any) []string {
	t.Helper()
	var arns []string
	for {
		status, out := a.acmIn(t, region, "ListCertificates", in)
		require.Equal(t, http.StatusOK, status, out)
		for _, s := range out["CertificateSummaryList"].([]any) {
			arns = append(arns, s.(map[string]any)["CertificateArn"].(string))
		}
		next, ok := out["NextToken"].(string)
		if !ok {
			return arns
		}
		in["NextToken"] = next
	}
}

func arnFor(t *testing.T, certs map[string]*aws.ACMCertificate, domain string) string {
	t.Helper()
	for arn, c := range certs {
		if c.DomainName == domain {
			return arn
		}
	}
	t.Fatalf("no certificate for %s", domain)
	return ""
}

func TestAWSFake_CertificateDiscovery(t *testing.T) {
	r := newRig(t)
	const region = "eu-west-1"
	allKeyTypes := []string{"RSA_1024", "RSA_2048", "RSA_3072", "RSA_4096", "EC_prime256v1", "EC_secp384r1", "EC_secp521r1"}

	t.Run("should list only what ACM lists by default, and the rest when asked, a page at a time", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.SeedACMCertificatesIn(region,
			aws.ACMCertificate{DomainName: "issued.test"},
			aws.ACMCertificate{DomainName: "expired.test", Status: "EXPIRED", KeyAlgorithm: "EC_prime256v1"},
			aws.ACMCertificate{DomainName: "inactive.test", Status: "INACTIVE", KeyAlgorithm: "EC_secp384r1"},
			aws.ACMCertificate{DomainName: "revoked.test", Status: "REVOKED"},
			aws.ACMCertificate{DomainName: "acme.test", KeyPairOrigin: "ACME"},
			aws.ACMCertificate{DomainName: "n2.test", RootHierarchyType: "N2_AMAZON_MANAGED"},
		))
		certs := cp.CertificatesIn(t, region)
		require.Len(t, certs, 6)
		for arn := range certs {
			require.Regexp(t, `^arn:aws:acm:eu-west-1:`+aws.AccountID(a.id)+`:certificate/`, arn)
		}
		require.True(t, certs[arnFor(t, certs, "expired.test")].NotAfter.Before(time.Now()), "an EXPIRED seed has expired")

		// Action
		defaults := a.listAll(t, region, map[string]any{})
		full := a.listAll(t, region, map[string]any{
			"MaxItems":                  1,
			"CertificateStatuses":       []string{"ISSUED", "EXPIRED", "INACTIVE"},
			"CertificateKeyPairOrigins": []string{"AWS_MANAGED", "ACME", "CUSTOMER_PROVIDED"},
			"Includes":                  map[string]any{"keyTypes": allKeyTypes},
		})
		n2 := a.listAll(t, region, map[string]any{"RootHierarchyTypes": []string{"N2_AMAZON_MANAGED"}})

		// Assert
		require.ElementsMatch(t, []string{arnFor(t, certs, "issued.test"), arnFor(t, certs, "revoked.test")}, defaults)
		require.ElementsMatch(t, []string{arnFor(t, certs, "issued.test"), arnFor(t, certs, "expired.test"),
			arnFor(t, certs, "inactive.test"), arnFor(t, certs, "acme.test")}, full)
		require.Equal(t, []string{arnFor(t, certs, "n2.test")}, n2)
		require.Empty(t, a.listAll(t, aws.Region, map[string]any{}), "another region holds its own certificates")
	})

	t.Run("should page at the cap when MaxItems asks for more, and at MaxItems again once it is lifted", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.SeedACMCertificatesIn(region,
			aws.ACMCertificate{DomainName: "a.test"}, aws.ACMCertificate{DomainName: "b.test"}, aws.ACMCertificate{DomainName: "c.test"}))
		cp.Seed(t, aws.CapACMListPage(region, 2))

		// Action
		cappedStatus, capped := a.acmIn(t, region, "ListCertificates", map[string]any{"MaxItems": 1000})
		all := a.listAll(t, region, map[string]any{"MaxItems": 1000})
		cp.Seed(t, aws.CapACMListPage(region, 0))
		liftedStatus, lifted := a.acmIn(t, region, "ListCertificates", map[string]any{"MaxItems": 1000})

		// Assert
		require.Equal(t, http.StatusOK, cappedStatus)
		require.Len(t, capped["CertificateSummaryList"], 2)
		require.NotEmpty(t, capped["NextToken"])
		require.Len(t, all, 3)
		require.Equal(t, http.StatusOK, liftedStatus)
		require.Len(t, lifted["CertificateSummaryList"], 3)
		require.NotContains(t, lifted, "NextToken")
	})

	t.Run("should refuse a page size over 1000", func(t *testing.T) {
		// Setup
		a := r.account(t)

		// Action
		status, out := a.acmIn(t, region, "ListCertificates", map[string]any{"MaxItems": 1001})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "ValidationException", out["__type"])
	})

	t.Run("should list, describe and download a REVOKED certificate with its revocation", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		revokedAt := time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)
		cp.Seed(t, aws.SeedACMCertificatesIn(region,
			aws.ACMCertificate{DomainName: "dated.test", Status: "REVOKED", RevokedAt: &revokedAt, RevocationReason: "KEY_COMPROMISE"},
			aws.ACMCertificate{DomainName: "undated.test", Status: "REVOKED"},
		))
		certs := cp.CertificatesIn(t, region)
		dated, undated := arnFor(t, certs, "dated.test"), arnFor(t, certs, "undated.test")

		// Action
		listed := a.listAll(t, region, map[string]any{"CertificateStatuses": []string{"REVOKED"}})
		_, datedOut := a.acmIn(t, region, "DescribeCertificate", map[string]any{"CertificateArn": dated})
		_, undatedOut := a.acmIn(t, region, "DescribeCertificate", map[string]any{"CertificateArn": undated})
		status, body := a.acmIn(t, region, "GetCertificate", map[string]any{"CertificateArn": dated})

		// Assert
		require.ElementsMatch(t, []string{dated, undated}, listed)
		detail := datedOut["Certificate"].(map[string]any)
		require.Equal(t, "REVOKED", detail["Status"])
		require.InDelta(t, revokedAt.Unix(), detail["RevokedAt"], 0)
		require.Equal(t, "KEY_COMPROMISE", detail["RevocationReason"])
		detail = undatedOut["Certificate"].(map[string]any)
		require.InDelta(t, time.Now().Unix(), detail["RevokedAt"], 60, "a seed without a date was revoked just now")
		require.Equal(t, "UNSPECIFIED", detail["RevocationReason"])
		require.Equal(t, http.StatusOK, status, body)
		require.Equal(t, certs[dated].Certificate, body["Certificate"])
	})

	t.Run("should report InUseBy and return the body of every certificate ACM has issued unless withheld", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		alb := "arn:aws:elasticloadbalancing:" + region + ":" + aws.AccountID(a.id) + ":loadbalancer/app/web/1"
		cdn := "arn:aws:cloudfront::" + aws.AccountID(a.id) + ":distribution/E1"
		cp.Seed(t, aws.SeedACMCertificatesIn(region,
			aws.ACMCertificate{DomainName: "served.test", InUseBy: []string{alb, cdn}},
			aws.ACMCertificate{DomainName: "expired.test", Status: "EXPIRED"},
			aws.ACMCertificate{DomainName: "inactive.test", Status: "INACTIVE"},
			aws.ACMCertificate{DomainName: "revoked.test", Status: "REVOKED"},
			aws.ACMCertificate{DomainName: "withheld.test", Status: "REVOKED", WithholdBody: true},
			aws.ACMCertificate{DomainName: "pending.test", Status: "PENDING_VALIDATION"},
		))
		certs := cp.CertificatesIn(t, region)

		// Action
		_, described := a.acmIn(t, region, "DescribeCertificate", map[string]any{"CertificateArn": arnFor(t, certs, "served.test")})
		bodies := map[string]int{}
		for _, d := range []string{"served.test", "expired.test", "inactive.test", "revoked.test", "withheld.test", "pending.test"} {
			status, out := a.acmIn(t, region, "GetCertificate", map[string]any{"CertificateArn": arnFor(t, certs, d)})
			if status == http.StatusOK {
				require.Equal(t, certs[arnFor(t, certs, d)].Certificate, out["Certificate"])
			}
			bodies[d] = status
		}

		// Assert
		require.ElementsMatch(t, []any{alb, cdn}, described["Certificate"].(map[string]any)["InUseBy"])
		require.Equal(t, map[string]int{"served.test": 200, "expired.test": 200, "inactive.test": 200, "revoked.test": 200, "withheld.test": 400, "pending.test": 400}, bodies)
	})

	t.Run("should refuse every call in a region the account has not enabled, and only there", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.RegionNotEnabled("eu-central-1")...)

		// Action
		status, out := a.acmIn(t, "eu-central-1", "ListCertificates", map[string]any{})
		stsStatus, stsBody := a.send(t, aws.STSIn("eu-central-1").Host(), "sts", "eu-central-1",
			map[string]string{"Content-Type": "application/x-www-form-urlencoded; charset=utf-8"},
			[]byte(url.Values{"Action": {"GetCallerIdentity"}, "Version": {"2011-06-15"}}.Encode()))

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "UnrecognizedClientException", out["__type"])
		require.Contains(t, out["message"], "The security token included in the request is invalid")
		require.Equal(t, http.StatusForbidden, stsStatus)
		require.Equal(t, "InvalidClientTokenId", errorCode(t, string(stsBody)))
		okStatus, _ := a.acmIn(t, "eu-west-1", "ListCertificates", map[string]any{})
		require.Equal(t, http.StatusOK, okStatus)

		cp.Seed(t, aws.RegionEnabled("eu-central-1")...)
		status, _ = a.acmIn(t, "eu-central-1", "ListCertificates", map[string]any{})
		require.Equal(t, http.StatusOK, status)
	})

	t.Run("should throttle past the seeded rate for one account and region only", func(t *testing.T) {
		// Setup
		a, other := r.account(t), r.account(t)
		a.cp(t).Seed(t, aws.ThrottleACM("us-west-2", map[string]float64{"ListCertificates": 2}))

		// Action
		var statuses []int
		var last map[string]any
		for range 3 {
			status, out := a.acmIn(t, "us-west-2", "ListCertificates", map[string]any{})
			statuses = append(statuses, status)
			last = out
		}

		// Assert
		require.Equal(t, []int{200, 200, 400}, statuses)
		require.Equal(t, "ThrottlingException", last["__type"])
		otherStatus, _ := other.acmIn(t, "us-west-2", "ListCertificates", map[string]any{})
		require.Equal(t, http.StatusOK, otherStatus)
		regionStatus, _ := a.acmIn(t, "us-east-2", "ListCertificates", map[string]any{})
		require.Equal(t, http.StatusOK, regionStatus)
	})

	t.Run("should wait the seeded latency before answering", func(t *testing.T) {
		// Setup
		a := r.account(t)
		a.cp(t).Seed(t, aws.SlowACM(region, map[string]time.Duration{"ListCertificates": 200 * time.Millisecond}))

		// Action
		start := time.Now()
		status, _ := a.acmIn(t, region, "ListCertificates", map[string]any{})

		// Assert
		require.Equal(t, http.StatusOK, status)
		require.GreaterOrEqual(t, time.Since(start), 200*time.Millisecond)
	})

	t.Run("should answer 503 to the pages an outage covers until it is lifted", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.SeedACMCertificatesIn(region, aws.ACMCertificate{DomainName: "a.test"}, aws.ACMCertificate{DomainName: "b.test"}))
		cp.Seed(t, aws.UnavailableACM(region, map[string]aws.ACMOutage{"ListCertificates": aws.ACMOutageLaterPages}))

		// Action
		firstStatus, first := a.acmIn(t, region, "ListCertificates", map[string]any{"MaxItems": 1})
		laterStatus, later := a.acmIn(t, region, "ListCertificates", map[string]any{"MaxItems": 1, "NextToken": first["NextToken"]})
		cp.Seed(t, aws.UnavailableACM(region, map[string]aws.ACMOutage{"ListCertificates": aws.ACMOutageNone}))
		liftedStatus, _ := a.acmIn(t, region, "ListCertificates", map[string]any{"MaxItems": 1, "NextToken": first["NextToken"]})

		// Assert
		require.Equal(t, http.StatusOK, firstStatus)
		require.Equal(t, http.StatusServiceUnavailable, laterStatus)
		require.Equal(t, "ServiceUnavailable", later["__type"])
		require.Equal(t, http.StatusOK, liftedStatus)
	})

	t.Run("should count a call the SDK retried once", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		cp.Seed(t, aws.UnavailableACM(region, map[string]aws.ACMOutage{"DescribeCertificate": aws.ACMOutageEveryCall}))
		describe := func(attempt int) int {
			status, _ := a.send(t, aws.ACMIn(region).Host(), "acm", region, map[string]string{
				"Content-Type":    "application/x-amz-json-1.1",
				"X-Amz-Target":    "CertificateManager.DescribeCertificate",
				"amz-sdk-request": "attempt=" + strconv.Itoa(attempt) + "; max=3",
			}, []byte(`{"CertificateArn":"arn:aws:acm:eu-west-1:1:certificate/x"}`))
			return status
		}

		// Action
		statuses := []int{describe(1), describe(2), describe(3), describe(1)}

		// Assert
		require.Equal(t, []int{503, 503, 503, 503}, statuses)
		require.Equal(t, 2, cp.ACMInvocations(t, region, "DescribeCertificate"))
	})
}

func TestAWSFake_AccountKey(t *testing.T) {
	r := newRig(t)

	t.Run("should sign a seeded account key into the same account as the key it names", func(t *testing.T) {
		// Setup
		a := r.account(t)
		cp := a.cp(t)
		keyID := a.id + "second"
		cp.Seed(t, aws.SeedAccountKey(a.id, keyID), aws.SeedACMCertificatesIn(aws.Region, aws.ACMCertificate{DomainName: "shared.test"}))
		second := a.as(keyID, aws.SecretAccessKey(keyID))

		// Action
		listed := second.listAll(t, aws.Region, map[string]any{})
		status, identity := second.callerIdentity(t)

		// Assert
		require.Equal(t, aws.AccountID(a.id), aws.AccountID(keyID))
		require.Equal(t, []string{arnFor(t, cp.CertificatesIn(t, aws.Region), "shared.test")}, listed)
		require.Equal(t, http.StatusOK, status, identity)
		require.Contains(t, identity, "<Account>"+aws.AccountID(a.id)+"</Account>")
		wrong, _ := a.as(keyID, aws.SecretAccessKey(a.id)).callerIdentity(t)
		require.Equal(t, http.StatusForbidden, wrong, "the key signs only with its own derived secret")
	})
}

package service_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	certauthoritytest "github.com/infisical/api/internal/domain/certificates/certauthority/testing"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/x509util"
)

type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

type certOpts struct {
	name         string
	rawSubject   []byte
	pub          any
	pathLen      *int
	keyUsage     x509.KeyUsage
	notBefore    time.Time
	notAfter     time.Time
	notCA        bool
	subjectKeyID []byte
}

func issueTestCert(t *testing.T, o certOpts, signer *testCA) *testCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pub := any(key.Public())
	if o.pub != nil {
		pub, key = o.pub, nil
	}
	if o.notBefore.IsZero() {
		o.notBefore = now.Add(-time.Hour)
	}
	if o.notAfter.IsZero() {
		o.notAfter = now.AddDate(1, 0, 0)
	}
	if o.keyUsage == 0 {
		o.keyUsage = x509.KeyUsageCertSign | x509.KeyUsageCRLSign
	}
	serial, _ := rand.Int(rand.Reader, big.NewInt(1<<62))
	tmpl := &x509.Certificate{
		SerialNumber: serial, Subject: pkix.Name{CommonName: o.name}, RawSubject: o.rawSubject,
		NotBefore: o.notBefore, NotAfter: o.notAfter, KeyUsage: o.keyUsage,
		BasicConstraintsValid: true, IsCA: !o.notCA, MaxPathLen: -1, SubjectKeyId: o.subjectKeyID,
	}
	if o.pathLen != nil {
		tmpl.MaxPathLen, tmpl.MaxPathLenZero = *o.pathLen, *o.pathLen == 0
	}
	parent, signKey := tmpl, any(key)
	if signer != nil {
		parent, signKey = signer.cert, signer.key
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, parent, pub, signKey)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return &testCA{cert: cert, key: key}
}

func pemOf(certs ...*testCA) string {
	parts := make([]string, len(certs))
	for i, c := range certs {
		parts[i] = x509util.CertificatePEM(c.cert.Raw)
	}
	return strings.Join(parts, "\n")
}

func intPtr(i int) *int { return &i }

// crossSigningSetup is an active root CA, its certificate, and an old root that can cross-sign it.
func crossSigningSetup(t *testing.T) (*service.Service, *fakeDeps, *models.CA, *x509.Certificate, *testCA) {
	t.Helper()
	svc, _, deps, ca, caCert, oldRoot := crossSigningSetupWithStore(t)
	return svc, deps, ca, caCert, oldRoot
}

func crossSigningSetupWithStore(t *testing.T) (*service.Service, *certauthoritytest.FakeStore, *fakeDeps, *models.CA, *x509.Certificate, *testCA) {
	t.Helper()
	svc, st, deps := newService(t)
	deps.plan.features[licensemodels.FeaturePkiCrossSignedCa] = true
	ca, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	_, active, err := svc.ActiveCert(t.Context(), actor, ca.ID())
	if err != nil {
		t.Fatal(err)
	}
	oldRoot := issueTestCert(t, certOpts{name: "Old Root"}, nil)
	return svc, st, deps, ca, active.Parsed, oldRoot
}

func crossSign(t *testing.T, caCert *x509.Certificate, signer *testCA, o certOpts) *testCA {
	t.Helper()
	o.rawSubject, o.pub, o.subjectKeyID = caCert.RawSubject, caCert.PublicKey, caCert.SubjectKeyId
	return issueTestCert(t, o, signer)
}

func TestCrossSigned_ImportGetReplaceDelete(t *testing.T) {
	svc, deps, ca, caCert, oldRoot := crossSigningSetup(t)
	copyCert := crossSign(t, caCert, oldRoot, certOpts{})

	out, err := svc.ImportCrossSigned(t.Context(), actor, ca.ID(), service.ImportCrossSignedInput{Certificate: pemOf(copyCert), CertificateChain: pemOf(oldRoot)})
	if err != nil {
		t.Fatal(err)
	}
	if out.ReplacedSerialNumber != nil || out.CrossSigned.Issuer != "CN=Old Root" || out.CrossSigned.CertificateChain != pemOf(oldRoot) {
		t.Fatalf("import %+v", out.CrossSigned)
	}

	_, got, err := svc.GetCrossSigned(t.Context(), actor, ca.ID())
	if err != nil || got == nil || got.Certificate != pemOf(copyCert) || got.SerialNumber != x509util.SerialToHex(copyCert.cert.SerialNumber) {
		t.Fatalf("get %+v, %v", got, err)
	}

	issued, err := svc.IssuedCertChain(t.Context(), *ca.Internal().ActiveCaCertID)
	if err != nil {
		t.Fatal(err)
	}
	if issued.IssuedChain != pemOf(copyCert, oldRoot) || issued.CaCertificate != x509util.CertificatePEM(caCert.Raw) {
		t.Fatalf("issued chain does not carry the cross-signed copy:\n%s", issued.IssuedChain)
	}

	replacement := crossSign(t, caCert, oldRoot, certOpts{})
	out, err = svc.ImportCrossSigned(t.Context(), actor, ca.ID(), service.ImportCrossSignedInput{Certificate: pemOf(replacement), CertificateChain: pemOf(oldRoot)})
	if err != nil || out.ReplacedSerialNumber == nil || *out.ReplacedSerialNumber != x509util.SerialToHex(copyCert.cert.SerialNumber) {
		t.Fatalf("replace %+v, %v", out, err)
	}

	deps.deniedResource[service.ActionEdit] = true
	if _, _, err := svc.DeleteCrossSigned(t.Context(), actor, ca.ID()); status(err) != 403 {
		t.Fatalf("delete without edit access: %v", err)
	}
	deps.deniedResource[service.ActionEdit] = false
	_, deleted, err := svc.DeleteCrossSigned(t.Context(), actor, ca.ID())
	if err != nil || deleted.SerialNumber != x509util.SerialToHex(replacement.cert.SerialNumber) {
		t.Fatalf("delete %+v, %v", deleted, err)
	}
	if _, _, err := svc.DeleteCrossSigned(t.Context(), actor, ca.ID()); status(err) != 404 || message(err) != "CA 'root' has no cross-signed certificate" {
		t.Fatalf("second delete: %v", err)
	}
	if _, got, _ := svc.GetCrossSigned(t.Context(), actor, ca.ID()); got != nil {
		t.Fatal("cross-signed certificate still there after delete")
	}
	issued, _ = svc.IssuedCertChain(t.Context(), *ca.Internal().ActiveCaCertID)
	if issued.IssuedChain != x509util.CertificatePEM(caCert.Raw) {
		t.Fatalf("issued chain after delete:\n%s", issued.IssuedChain)
	}
}

func TestCrossSigned_RejectionsLeaveNothingStored(t *testing.T) {
	svc, deps, ca, caCert, oldRoot := crossSigningSetup(t)
	oldIntermediate := issueTestCert(t, certOpts{name: "Old Intermediate", pathLen: intPtr(0)}, oldRoot)
	shortRoot := issueTestCert(t, certOpts{name: "Short Root", notAfter: now.AddDate(0, 1, 0)}, nil)
	freeIntermediate := issueTestCert(t, certOpts{name: "Old Free Intermediate"}, oldRoot)
	stranger := issueTestCert(t, certOpts{name: "Stranger"}, nil)

	cases := []struct {
		name  string
		cert  string
		chain string
		want  string
	}{
		{"CA's own certificate", x509util.CertificatePEM(caCert.Raw), pemOf(oldRoot), "This certificate is self-signed. Have the old CA sign the CSR from this CA."},
		{"two certificates", pemOf(oldRoot, oldRoot), pemOf(oldRoot), "Paste a single PEM-encoded certificate, including its BEGIN and END lines."},
		{"other key", pemOf(issueTestCert(t, certOpts{rawSubject: caCert.RawSubject}, oldRoot)), pemOf(oldRoot), "This certificate's key doesn't match this CA. Have the old CA sign the CSR from this CA."},
		{"not a CA", pemOf(crossSign(t, caCert, oldRoot, certOpts{notCA: true})), pemOf(oldRoot), "This isn't a CA certificate. Have the old CA sign the CSR as a CA certificate."},
		{"cannot sign", pemOf(crossSign(t, caCert, oldRoot, certOpts{keyUsage: x509.KeyUsageDigitalSignature})), pemOf(oldRoot), "This certificate can't sign certificates. Have the old CA include the Certificate Sign key usage."},
		{"no chain", pemOf(crossSign(t, caCert, oldRoot, certOpts{})), "", "Paste the old CA's certificates in the certificate chain, starting with the CA that signed this certificate and ending with its root."},
		{"wrong signer first", pemOf(crossSign(t, caCert, oldRoot, certOpts{})), pemOf(stranger), "The first certificate in the chain didn't sign this certificate. Start the chain with the old CA that signed it."},
		{"chain without root", pemOf(crossSign(t, caCert, freeIntermediate, certOpts{})), pemOf(freeIntermediate), "The chain doesn't end with a root certificate. Add the old CA's root certificate at the end."},
		{"issuer path length", pemOf(crossSign(t, caCert, oldIntermediate, certOpts{})), pemOf(oldIntermediate, oldRoot), "Certificate 1 in the chain (Old Intermediate) allows fewer CA levels below it than this CA needs. Have an old CA without that path length limit sign the CSR."},
		{"chain expires first", pemOf(crossSign(t, caCert, shortRoot, certOpts{})), pemOf(shortRoot), "Certificate 1 in the chain (Short Root) expires on Apr 1, 2026, before this cross-signed certificate. Have the old CA sign a cross-signed certificate that expires by then."},
		{"not a certificate in the chain", pemOf(crossSign(t, caCert, oldRoot, certOpts{})), "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", "The certificate chain contains a block that is not a valid certificate. Paste each certificate in full, including its BEGIN and END lines."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.ImportCrossSigned(t.Context(), actor, ca.ID(), service.ImportCrossSignedInput{Certificate: tc.cert, CertificateChain: tc.chain})
			if status(err) != 400 || message(err) != tc.want {
				t.Fatalf("got %v", err)
			}
			if _, got, _ := svc.GetCrossSigned(t.Context(), actor, ca.ID()); got != nil {
				t.Fatal("rejected import stored a cross-signed certificate")
			}
		})
	}

	deps.plan.features[licensemodels.FeaturePkiCrossSignedCa] = false
	if _, err := svc.ImportCrossSigned(t.Context(), actor, ca.ID(), service.ImportCrossSignedInput{Certificate: pemOf(crossSign(t, caCert, oldRoot, certOpts{})), CertificateChain: pemOf(oldRoot)}); status(err) != 400 {
		t.Fatalf("without the plan feature: %v", err)
	}
	if _, err := svc.ImportCrossSigned(t.Context(), actor, uuid.New(), service.ImportCrossSignedInput{}); status(err) != 404 {
		t.Fatalf("unknown CA: %v", err)
	}
}

func TestCrossSigned_PathLengthIsRecorded(t *testing.T) {
	svc, st, _, ca, caCert, _ := crossSigningSetupWithStore(t)
	limitedRoot := issueTestCert(t, certOpts{name: "Limited Root", pathLen: intPtr(3)}, nil)
	copyCert := crossSign(t, caCert, limitedRoot, certOpts{pathLen: intPtr(2)})
	if _, err := svc.ImportCrossSigned(t.Context(), actor, ca.ID(), service.ImportCrossSignedInput{Certificate: pemOf(copyCert), CertificateChain: pemOf(limitedRoot)}); err != nil {
		t.Fatal(err)
	}
	row, err := st.FindCrossSigned(t.Context(), ca.ID())
	if err != nil || row == nil || row.MaxPathLength == nil || *row.MaxPathLength != 2 {
		t.Fatalf("maxPathLength %+v, %v", row, err)
	}
}

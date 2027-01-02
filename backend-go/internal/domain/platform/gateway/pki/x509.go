// Package pki issues the X.509 and SSH certificates gateways and relays authenticate with. It is
// pure: callers load and decrypt the certificate authorities and store what it generates.
package pki

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1" //nolint:gosec // RFC 5280 key identifier, not a security boundary
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"fmt"
	"math/big"
	"strings"
	"time"
)

const (
	rsaKeyBits = 2048
	// certClockSkew backdates the start and pushes out the end of every certificate.
	certClockSkew = 2 * time.Minute
	caExpiryYear  = 2045
)

var (
	oidBasicConstraints    = asn1.ObjectIdentifier{2, 5, 29, 19}
	oidCertificatePolicies = asn1.ObjectIdentifier{2, 5, 29, 32}
	oidAnyPolicy           = asn1.ObjectIdentifier{2, 5, 29, 32, 0}
	oidExtendedKeyUsage    = asn1.ObjectIdentifier{2, 5, 29, 37}
	oidServerAuth          = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 1}
	oidClientAuth          = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 2}

	oidOrganization       = asn1.ObjectIdentifier{2, 5, 4, 10}
	oidOrganizationalUnit = asn1.ObjectIdentifier{2, 5, 4, 11}
	oidCommonName         = asn1.ObjectIdentifier{2, 5, 4, 3}
)

// rdn is one attribute of a subject. Subjects are built attribute by attribute because the order
// is part of the certificate and pkix.Name would reorder it.
type rdn struct {
	oid   asn1.ObjectIdentifier
	value string
}

func org(value string) rdn        { return rdn{oidOrganization, value} }
func orgUnit(value string) rdn    { return rdn{oidOrganizationalUnit, value} }
func commonName(value string) rdn { return rdn{oidCommonName, value} }

func subject(attributes ...rdn) ([]byte, error) {
	sequence := make(pkix.RDNSequence, 0, len(attributes))
	for _, attribute := range attributes {
		sequence = append(sequence, pkix.RelativeDistinguishedNameSET{{Type: attribute.oid, Value: attribute.value}})
	}
	return asn1.Marshal(sequence)
}

func newSerialNumber() (*big.Int, error) {
	serial := make([]byte, 20)
	if _, err := rand.Read(serial); err != nil {
		return nil, err
	}
	serial[0] &= 0x7f
	if serial[0] == 0 {
		serial[0] = 0x01
	}
	return new(big.Int).SetBytes(serial), nil
}

func caExpiry(now time.Time) time.Time {
	return time.Date(caExpiryYear, now.Month(), now.Day(), now.Hour(), now.Minute(), now.Second(), now.Nanosecond(), now.Location())
}

func subjectKeyID(key *rsa.PublicKey) []byte {
	sum := sha1.Sum(x509.MarshalPKCS1PublicKey(key)) //nolint:gosec // see import
	return sum[:]
}

func extension(oid asn1.ObjectIdentifier, critical bool, value any) (pkix.Extension, error) {
	der, err := asn1.Marshal(value)
	if err != nil {
		return pkix.Extension{}, err
	}
	return pkix.Extension{Id: oid, Critical: critical, Value: der}, nil
}

// leafExtensions are the extensions every end-entity certificate carries beyond key usage and
// the key identifiers: non-critical basic constraints, the any-policy, and a critical extended
// key usage.
func leafExtensions(extendedKeyUsage asn1.ObjectIdentifier) ([]pkix.Extension, error) {
	basicConstraints, err := extension(oidBasicConstraints, false, struct{}{})
	if err != nil {
		return nil, err
	}
	type policyInformation struct{ Policy asn1.ObjectIdentifier }
	policies, err := extension(oidCertificatePolicies, false, []policyInformation{{oidAnyPolicy}})
	if err != nil {
		return nil, err
	}
	usage, err := extension(oidExtendedKeyUsage, true, []asn1.ObjectIdentifier{extendedKeyUsage})
	if err != nil {
		return nil, err
	}
	return []pkix.Extension{basicConstraints, policies, usage}, nil
}

type certificateAuthority struct {
	certificate *x509.Certificate
	key         *rsa.PrivateKey
}

func parseCA(certificateDER, pkcs8Key []byte) (*certificateAuthority, error) {
	certificate, err := x509.ParseCertificate(certificateDER)
	if err != nil {
		return nil, fmt.Errorf("pki: parsing CA certificate: %w", err)
	}
	parsed, err := x509.ParsePKCS8PrivateKey(pkcs8Key)
	if err != nil {
		return nil, fmt.Errorf("pki: parsing CA key: %w", err)
	}
	key, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("pki: CA key is %T, want RSA", parsed)
	}
	return &certificateAuthority{certificate: certificate, key: key}, nil
}

func (ca *certificateAuthority) pkcs8() ([]byte, error) { return x509.MarshalPKCS8PrivateKey(ca.key) }

// newRootCA self-signs a root. It carries key usage and a key identifier only, as the roots
// already stored do.
func newRootCA(now time.Time, attributes ...rdn) (*certificateAuthority, error) {
	key, err := rsa.GenerateKey(rand.Reader, rsaKeyBits)
	if err != nil {
		return nil, err
	}
	rawSubject, err := subject(attributes...)
	if err != nil {
		return nil, err
	}
	serial, err := newSerialNumber()
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		SerialNumber: serial, RawSubject: rawSubject,
		NotBefore: now.Add(-certClockSkew), NotAfter: caExpiry(now).Add(certClockSkew),
		SignatureAlgorithm: x509.SHA256WithRSA,
		KeyUsage:           x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		SubjectKeyId:       subjectKeyID(&key.PublicKey),
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	return &certificateAuthority{certificate: certificate, key: key}, nil
}

// newIntermediateCA issues a CA that may itself sign pathLength further levels of CA.
func (ca *certificateAuthority) newIntermediateCA(now time.Time, pathLength int, attributes ...rdn) (*certificateAuthority, error) {
	key, err := rsa.GenerateKey(rand.Reader, rsaKeyBits)
	if err != nil {
		return nil, err
	}
	rawSubject, err := subject(attributes...)
	if err != nil {
		return nil, err
	}
	serial, err := newSerialNumber()
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		SerialNumber: serial, RawSubject: rawSubject,
		NotBefore: now.Add(-certClockSkew), NotAfter: caExpiry(now).Add(certClockSkew),
		SignatureAlgorithm:    x509.SHA256WithRSA,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		BasicConstraintsValid: true, IsCA: true, MaxPathLen: pathLength, MaxPathLenZero: pathLength == 0,
		SubjectKeyId: subjectKeyID(&key.PublicKey),
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.certificate, &key.PublicKey, ca.key)
	if err != nil {
		return nil, err
	}
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	return &certificateAuthority{certificate: certificate, key: key}, nil
}

// issueLeaf signs an end-entity certificate for a fresh key and returns both as PEM.
func (ca *certificateAuthority) issueLeaf(template *x509.Certificate, rawSubject []byte) (certificatePEM, keyPEM string, err error) {
	key, err := rsa.GenerateKey(rand.Reader, rsaKeyBits)
	if err != nil {
		return "", "", err
	}
	serial, err := newSerialNumber()
	if err != nil {
		return "", "", err
	}
	template.SerialNumber, template.RawSubject = serial, rawSubject
	template.SignatureAlgorithm = x509.SHA256WithRSA
	template.SubjectKeyId = subjectKeyID(&key.PublicKey)
	der, err := x509.CreateCertificate(rand.Reader, template, ca.certificate, &key.PublicKey, ca.key)
	if err != nil {
		return "", "", err
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return "", "", err
	}
	return certificateToPEM(der), string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})), nil
}

// certificateToPEM has no trailing newline, which is how chains are stored and joined.
func certificateToPEM(der []byte) string {
	return strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})))
}

func pemChain(certificates ...*x509.Certificate) string {
	blocks := make([]string, 0, len(certificates))
	for _, certificate := range certificates {
		blocks = append(blocks, certificateToPEM(certificate.Raw))
	}
	return strings.Join(blocks, "\n")
}

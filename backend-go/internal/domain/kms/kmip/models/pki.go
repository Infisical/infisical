package models

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1" //nolint:gosec // RFC 5280 key identifiers are SHA-1 of the public key, not a security use
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/crypto/pqc"
)

var (
	// ErrUnsupportedKeyAlgorithm marks a key type no KMIP certificate can carry.
	ErrUnsupportedKeyAlgorithm = errors.New("key algorithm is not supported")
	ErrInvalidCSR              = errors.New("Invalid CSR signature")

	ErrNotBeforeBeforeCA = errors.New("notBefore date is before CA certificate's notBefore date")
	ErrNotBeforeAfterEnd = errors.New("notBefore date is after notAfter date")
	ErrNotAfterAfterCA   = errors.New("notAfter date is after CA certificate's notAfter date")
)

const (
	rootCAValidity         = 20 * 365 * 24 * time.Hour
	intermediateCAValidity = 10 * 365 * 24 * time.Hour
)

// OrgConfig is an organization's KMIP certificate hierarchy as stored: a root CA and one
// intermediate each for server and client certificates. Certificates are DER, private keys PKCS#8
// DER and chains PEM, all encrypted with the organization's data key.
type OrgConfig struct {
	ID             uuid.UUID
	OrgID          uuid.UUID
	CAKeyAlgorithm KeyAlgorithm

	RootCAIssuedAt             time.Time
	RootCAExpiration           time.Time
	RootCASerialNumber         string
	EncryptedRootCACertificate []byte
	EncryptedRootCAPrivateKey  []byte

	ServerCAIssuedAt             time.Time
	ServerCAExpiration           time.Time
	ServerCASerialNumber         string
	EncryptedServerCACertificate []byte
	EncryptedServerCAChain       []byte
	EncryptedServerCAPrivateKey  []byte

	ClientCAIssuedAt             time.Time
	ClientCAExpiration           time.Time
	ClientCASerialNumber         string
	EncryptedClientCACertificate []byte
	EncryptedClientCAChain       []byte
	EncryptedClientCAPrivateKey  []byte
}

// Authority is one certificate authority in the clear.
type Authority struct {
	CertificateDER []byte
	PrivateKeyDER  []byte
	// ChainPEM is the certificates above this one; empty for the root.
	ChainPEM     string
	SerialNumber string
	IssuedAt     time.Time
	Expiration   time.Time
}

// Hierarchy is an organization's three KMIP certificate authorities in the clear.
type Hierarchy struct {
	CAKeyAlgorithm KeyAlgorithm
	Root           Authority
	Server         Authority
	Client         Authority
}

// NewSerialNumber returns 20 random bytes as hex. The top bit is cleared so the value is a positive
// ASN.1 integer, and the first byte is never zero so the stored form keeps its 40 characters.
func NewSerialNumber() (string, error) {
	b := make([]byte, 20)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[0] &= 0x7f
	if b[0] == 0 {
		b[0] = 0x01
	}
	return hex.EncodeToString(b), nil
}

func serialInt(serial string) *big.Int {
	n, _ := new(big.Int).SetString(serial, 16)
	return n
}

func generateKey(algorithm KeyAlgorithm) (crypto.Signer, error) {
	switch algorithm {
	case RSA2048:
		return rsa.GenerateKey(rand.Reader, 2048)
	case RSA3072:
		return rsa.GenerateKey(rand.Reader, 3072)
	case RSA4096:
		return rsa.GenerateKey(rand.Reader, 4096)
	case ECDSAP256:
		return ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	case ECDSAP384:
		return ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	case ECDSAP521:
		return ecdsa.GenerateKey(elliptic.P521(), rand.Reader)
	default:
		return nil, fmt.Errorf("%w: %s", ErrUnsupportedKeyAlgorithm, algorithm)
	}
}

// keyAlgorithmOf names the key type of a public key, as recorded for a certificate issued from a CSR.
func keyAlgorithmOf(pub crypto.PublicKey) (KeyAlgorithm, error) {
	switch key := pub.(type) {
	case *rsa.PublicKey:
		switch key.N.BitLen() {
		case 2048:
			return RSA2048, nil
		case 3072:
			return RSA3072, nil
		case 4096:
			return RSA4096, nil
		}
	case *ecdsa.PublicKey:
		switch key.Curve {
		case elliptic.P256():
			return ECDSAP256, nil
		case elliptic.P384():
			return ECDSAP384, nil
		case elliptic.P521():
			return ECDSAP521, nil
		}
	}
	return "", ErrUnsupportedKeyAlgorithm
}

// subjectKeyID is the SHA-1 of the subject public key bits, as the TS certificate library computes it.
func subjectKeyID(spki []byte) ([]byte, error) {
	var info struct {
		Algorithm pkix.AlgorithmIdentifier
		PublicKey asn1.BitString
	}
	if _, err := asn1.Unmarshal(spki, &info); err != nil {
		return nil, err
	}
	sum := sha1.Sum(info.PublicKey.Bytes) //nolint:gosec // see import
	return sum[:], nil
}

// SubjectKey is the key a leaf certificate certifies.
type SubjectKey struct {
	Algorithm     KeyAlgorithm
	PublicKeySPKI []byte
	// PrivateKeyPEM is PKCS#8; empty when the key came from the caller's CSR.
	PrivateKeyPEM string
}

// NewClassicalSubjectKey generates an RSA or ECDSA key pair.
func NewClassicalSubjectKey(algorithm KeyAlgorithm) (*SubjectKey, error) {
	key, err := generateKey(algorithm)
	if err != nil {
		return nil, err
	}
	spki, err := x509.MarshalPKIXPublicKey(key.Public())
	if err != nil {
		return nil, err
	}
	privatePEM, err := privateKeyPEM(key)
	if err != nil {
		return nil, err
	}
	return &SubjectKey{Algorithm: algorithm, PublicKeySPKI: spki, PrivateKeyPEM: privatePEM}, nil
}

// NewPostQuantumSubjectKey wraps an ML-DSA or SLH-DSA key pair generated outside the model,
// since generating one runs an external process.
func NewPostQuantumSubjectKey(algorithm KeyAlgorithm, publicKeySPKI, privateKeyPKCS8 []byte) (*SubjectKey, error) {
	if !algorithm.IsPostQuantum() {
		return nil, fmt.Errorf("%w: %s", ErrUnsupportedKeyAlgorithm, algorithm)
	}
	return &SubjectKey{
		Algorithm:     algorithm,
		PublicKeySPKI: publicKeySPKI,
		PrivateKeyPEM: string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privateKeyPKCS8})),
	}, nil
}

// CertificatePEM encodes a DER certificate as PEM without a trailing newline.
func CertificatePEM(der []byte) string {
	return strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})))
}

// ChainPEM joins certificates, leaf-most first, into one PEM chain.
func ChainPEM(ders ...[]byte) string {
	parts := make([]string, len(ders))
	for i, der := range ders {
		parts[i] = CertificatePEM(der)
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

func privateKeyPEM(key crypto.Signer) (string, error) {
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return "", err
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})), nil
}

func newAuthority(template *x509.Certificate, parent *x509.Certificate, parentKey crypto.Signer, algorithm KeyAlgorithm, chainPEM string) (Authority, *x509.Certificate, crypto.Signer, error) {
	key, err := generateKey(algorithm)
	if err != nil {
		return Authority{}, nil, nil, err
	}
	serial, err := NewSerialNumber()
	if err != nil {
		return Authority{}, nil, nil, err
	}
	template.SerialNumber = serialInt(serial)
	template.BasicConstraintsValid = true
	template.IsCA = true
	spki, err := x509.MarshalPKIXPublicKey(key.Public())
	if err != nil {
		return Authority{}, nil, nil, err
	}
	if template.SubjectKeyId, err = subjectKeyID(spki); err != nil {
		return Authority{}, nil, nil, err
	}
	if parent == nil {
		parent, parentKey = template, key
	}
	der, err := x509.CreateCertificate(rand.Reader, template, parent, key.Public(), parentKey)
	if err != nil {
		return Authority{}, nil, nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return Authority{}, nil, nil, err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return Authority{}, nil, nil, err
	}
	return Authority{
		CertificateDER: der, PrivateKeyDER: keyDER, ChainPEM: chainPEM, SerialNumber: serial,
		IssuedAt: template.NotBefore, Expiration: template.NotAfter,
	}, cert, key, nil
}

// NewHierarchy creates an organization's KMIP certificate authorities: a root valid for twenty
// years that may sign one level of CAs, and server and client intermediates valid for ten.
func NewHierarchy(orgID uuid.UUID, algorithm KeyAlgorithm, now time.Time) (*Hierarchy, error) {
	now = now.UTC().Truncate(time.Second)
	org := []string{orgID.String()}

	root, rootCert, rootKey, err := newAuthority(&x509.Certificate{
		Subject:   pkix.Name{CommonName: "KMIP Root CA", OrganizationalUnit: org},
		NotBefore: now, NotAfter: now.Add(rootCAValidity),
		KeyUsage:   x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		MaxPathLen: 1,
	}, nil, nil, algorithm, "")
	if err != nil {
		return nil, fmt.Errorf("create KMIP root CA: %w", err)
	}
	rootPEM := CertificatePEM(root.CertificateDER)

	intermediate := func(commonName string) (Authority, error) {
		authority, _, _, err := newAuthority(&x509.Certificate{
			Subject:   pkix.Name{CommonName: commonName, OrganizationalUnit: org},
			NotBefore: now, NotAfter: now.Add(intermediateCAValidity),
			KeyUsage:   x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
			MaxPathLen: 0, MaxPathLenZero: true,
		}, rootCert, rootKey, algorithm, rootPEM)
		if err != nil {
			return Authority{}, fmt.Errorf("create %s: %w", commonName, err)
		}
		return authority, nil
	}
	server, err := intermediate("KMIP Server Intermediate CA")
	if err != nil {
		return nil, err
	}
	client, err := intermediate("KMIP Client Intermediate CA")
	if err != nil {
		return nil, err
	}
	return &Hierarchy{CAKeyAlgorithm: algorithm, Root: root, Server: server, Client: client}, nil
}

// IssuedCertificate is a leaf certificate just signed by one of the intermediates.
type IssuedCertificate struct {
	SerialNumber   string
	KeyAlgorithm   KeyAlgorithm
	CertificateDER []byte
	// PrivateKeyPEM is empty when the key came from the caller's CSR.
	PrivateKeyPEM string
	IssuedAt      time.Time
	Expiration    time.Time
}

func (a *Authority) signer() (*x509.Certificate, crypto.Signer, error) {
	cert, err := x509.ParseCertificate(a.CertificateDER)
	if err != nil {
		return nil, nil, fmt.Errorf("parse KMIP CA certificate: %w", err)
	}
	key, err := x509.ParsePKCS8PrivateKey(a.PrivateKeyDER)
	if err != nil {
		return nil, nil, fmt.Errorf("parse KMIP CA private key: %w", err)
	}
	signer, ok := key.(crypto.Signer)
	if !ok {
		return nil, nil, ErrUnsupportedKeyAlgorithm
	}
	return cert, signer, nil
}

var (
	oidAnyPolicy        = x509.OID{}
	oidExtKeyUsage      = asn1.ObjectIdentifier{2, 5, 29, 37}
	oidClientAuth       = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 2}
	oidServerAuth       = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 1}
	anyPolicyComponents = []uint64{2, 5, 29, 32, 0}
)

func init() {
	oid, err := x509.OIDFromInts(anyPolicyComponents)
	if err != nil {
		panic(err)
	}
	oidAnyPolicy = oid
}

// leafBasicConstraints marks a leaf as not a CA in a non-critical extension, as the TS backend
// issues it; the standard library only emits basic constraints as critical.
var leafBasicConstraints = pkix.Extension{Id: asn1.ObjectIdentifier{2, 5, 29, 19}, Critical: false, Value: []byte{0x30, 0x00}}

// criticalExtKeyUsage encodes the extended key usage as a critical extension, which the standard
// library only emits as non-critical.
func criticalExtKeyUsage(usage asn1.ObjectIdentifier) (pkix.Extension, error) {
	value, err := asn1.Marshal([]asn1.ObjectIdentifier{usage})
	if err != nil {
		return pkix.Extension{}, err
	}
	return pkix.Extension{Id: oidExtKeyUsage, Critical: true, Value: value}, nil
}

// issue signs a leaf certificate valid from now for ttl, refusing a lifetime outside the CA's own.
func (a *Authority) issue(template *x509.Certificate, key *SubjectKey, extKeyUsage asn1.ObjectIdentifier, now time.Time, ttl time.Duration) (*IssuedCertificate, error) {
	caCert, caKey, err := a.signer()
	if err != nil {
		return nil, err
	}
	notBefore := now.UTC().Truncate(time.Second)
	notAfter := notBefore.Add(ttl)
	switch {
	case notBefore.Before(caCert.NotBefore):
		return nil, ErrNotBeforeBeforeCA
	case notBefore.After(notAfter):
		return nil, ErrNotBeforeAfterEnd
	case notAfter.After(caCert.NotAfter):
		return nil, ErrNotAfterAfterCA
	}
	serial, err := NewSerialNumber()
	if err != nil {
		return nil, err
	}
	eku, err := criticalExtKeyUsage(extKeyUsage)
	if err != nil {
		return nil, err
	}
	template.SerialNumber = serialInt(serial)
	template.NotBefore, template.NotAfter = notBefore, notAfter
	template.Policies = []x509.OID{oidAnyPolicy}
	template.ExtraExtensions = append(template.ExtraExtensions, leafBasicConstraints, eku)
	if template.SubjectKeyId, err = subjectKeyID(key.PublicKeySPKI); err != nil {
		return nil, err
	}
	var der []byte
	if key.Algorithm.IsPostQuantum() {
		der, err = createPostQuantumLeaf(template, key.PublicKeySPKI, caCert, caKey)
	} else {
		var pub any
		if pub, err = x509.ParsePKIXPublicKey(key.PublicKeySPKI); err != nil {
			return nil, err
		}
		der, err = x509.CreateCertificate(rand.Reader, template, caCert, pub, caKey)
	}
	if err != nil {
		return nil, err
	}
	return &IssuedCertificate{
		SerialNumber: serial, KeyAlgorithm: key.Algorithm, CertificateDER: der,
		PrivateKeyPEM: key.PrivateKeyPEM, IssuedAt: notBefore, Expiration: notAfter,
	}, nil
}

// createPostQuantumLeaf certifies an ML-DSA or SLH-DSA key, which crypto/x509 cannot encode. The
// standard library still builds the names and extensions, in a certificate for the CA's own public
// key, so both kinds of leaf carry byte-identical extensions; the pqc package then re-signs them
// around the subject's key with the same signature algorithm.
func createPostQuantumLeaf(template *x509.Certificate, publicKeySPKI []byte, caCert *x509.Certificate, caKey crypto.Signer) ([]byte, error) {
	placeholderDER, err := x509.CreateCertificate(rand.Reader, template, caCert, caCert.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	placeholder, err := x509.ParseCertificate(placeholderDER)
	if err != nil {
		return nil, err
	}
	// ClassicalSigner signs in memory, so there is no I/O for a context to bound.
	return pqc.CreateCertificate(context.Background(), &pqc.CertificateTemplate{
		SerialNumber: placeholder.SerialNumber, RawIssuer: placeholder.RawIssuer, RawSubject: placeholder.RawSubject,
		NotBefore: placeholder.NotBefore, NotAfter: placeholder.NotAfter,
		PublicKeySPKI: publicKeySPKI, Extensions: placeholder.Extensions,
	}, pqc.ClassicalSigner{Key: caKey, Algorithm: placeholder.SignatureAlgorithm})
}

const clientKeyUsage = x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment | x509.KeyUsageKeyAgreement

// clientSubject orders the name the way the TS backend builds it: C, O, OU, ST, CN, L.
func clientSubject(clientID uuid.UUID, projectID string, from *pkix.Name) pkix.Name {
	var names []pkix.AttributeTypeAndValue
	add := func(oid asn1.ObjectIdentifier, values ...string) {
		if len(values) > 0 && values[0] != "" {
			names = append(names, pkix.AttributeTypeAndValue{Type: oid, Value: values[0]})
		}
	}
	if from != nil {
		add(asn1.ObjectIdentifier{2, 5, 4, 6}, from.Country...)
		add(asn1.ObjectIdentifier{2, 5, 4, 10}, from.Organization...)
	}
	add(asn1.ObjectIdentifier{2, 5, 4, 11}, projectID)
	if from != nil {
		add(asn1.ObjectIdentifier{2, 5, 4, 8}, from.Province...)
	}
	add(asn1.ObjectIdentifier{2, 5, 4, 3}, clientID.String())
	if from != nil {
		add(asn1.ObjectIdentifier{2, 5, 4, 7}, from.Locality...)
	}
	return pkix.Name{ExtraNames: names}
}

// IssueClientCertificate certifies a key generated for a KMIP client. The subject is the client's
// ID with its project as the organizational unit, which is how a KMIP server recognizes the client.
func (a *Authority) IssueClientCertificate(clientID uuid.UUID, projectID string, key *SubjectKey, now time.Time, ttl time.Duration) (*IssuedCertificate, error) {
	return a.issue(&x509.Certificate{Subject: clientSubject(clientID, projectID, nil), KeyUsage: clientKeyUsage}, key, oidClientAuth, now, ttl)
}

// CSR is a client's certificate signing request.
type CSR struct {
	request *x509.CertificateRequest
}

// ParseCSR decodes a PEM certificate signing request.
func ParseCSR(csrPEM string) (*CSR, error) {
	block, _ := pem.Decode([]byte(csrPEM))
	if block == nil {
		return nil, errors.New("CSR is not valid PEM")
	}
	request, err := x509.ParseCertificateRequest(block.Bytes)
	if err != nil {
		return nil, err
	}
	return &CSR{request: request}, nil
}

// PostQuantumVerifier checks the signature of a DER certificate request signed with an ML-DSA or
// SLH-DSA key, which runs an external process.
type PostQuantumVerifier func(requestDER []byte) (bool, error)

// SignClientCSR certifies the key in a client's CSR once its key type is allowed and its signature
// verifies. Only the organization, locality, province and country of the requested subject are
// kept; the common name and organizational unit are always the client and its project.
func (a *Authority) SignClientCSR(clientID uuid.UUID, projectID string, csr *CSR, verifyPostQuantum PostQuantumVerifier, now time.Time, ttl time.Duration) (*IssuedCertificate, error) {
	algorithm, err := csrKeyAlgorithm(csr.request)
	if err != nil {
		return nil, err
	}
	if algorithm.IsPostQuantum() {
		valid, err := verifyPostQuantum(csr.request.Raw)
		if err != nil {
			return nil, err
		}
		if !valid {
			return nil, ErrInvalidCSR
		}
	} else if err := csr.request.CheckSignature(); err != nil {
		return nil, ErrInvalidCSR
	}
	key := &SubjectKey{Algorithm: algorithm, PublicKeySPKI: csr.request.RawSubjectPublicKeyInfo}
	return a.issue(&x509.Certificate{Subject: clientSubject(clientID, projectID, &csr.request.Subject), KeyUsage: clientKeyUsage}, key, oidClientAuth, now, ttl)
}

// UnissuableAltNameError names the entry of a server's hostname list no certificate can carry.
type UnissuableAltNameError struct{ AltName string }

func (e *UnissuableAltNameError) Error() string {
	return fmt.Sprintf("Cannot issue a KMIP server certificate for %q. %s.", e.AltName, HostnamesOrIPsMessage)
}

// IssueServerCertificate certifies a key generated for a KMIP server for the comma-separated
// hostnames and IPs in altNames.
func (a *Authority) IssueServerCertificate(commonName, altNames string, key *SubjectKey, now time.Time, ttl time.Duration) (*IssuedCertificate, error) {
	template := &x509.Certificate{
		Subject:  pkix.Name{CommonName: commonName},
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
	}
	for _, altName := range strings.Split(altNames, ",") {
		altName = strings.TrimSpace(altName)
		kind, ok := AltNameTypeOf(altName)
		if !ok {
			return nil, &UnissuableAltNameError{AltName: altName}
		}
		if kind == AltNameIP {
			template.IPAddresses = append(template.IPAddresses, net.ParseIP(altName))
		} else {
			template.DNSNames = append(template.DNSNames, altName)
		}
	}
	return a.issue(template, key, oidServerAuth, now, ttl)
}

// PublicKeyPEM returns the SPKI public key of a DER certificate as PEM.
func PublicKeyPEM(certificateDER []byte) (string, error) {
	cert, err := x509.ParseCertificate(certificateDER)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: cert.RawSubjectPublicKeyInfo}))), nil
}

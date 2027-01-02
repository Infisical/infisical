package models

import (
	"crypto/sha1" //nolint:gosec // SHA-1 thumbprints are part of the API, not a security control.
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/hex"
	"encoding/pem"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// ParseCertificate reads a certificate stored either as PEM or DER.
func ParseCertificate(raw []byte) (*x509.Certificate, error) {
	if block, _ := pem.Decode(raw); block != nil {
		raw = block.Bytes
	}
	cert, err := x509.ParseCertificate(raw)
	if err != nil {
		return nil, errutil.BadRequest("Failed to parse certificate")
	}
	return cert, nil
}

// EncodePEM is the canonical PEM text of a certificate, as the TS x509 library prints it.
func EncodePEM(cert *x509.Certificate) string {
	return strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})))
}

// FormatFingerprint prints a digest as upper-case hex pairs joined by colons ("1A:2F:...").
func FormatFingerprint(digest []byte) string {
	h := strings.ToUpper(hex.EncodeToString(digest))
	pairs := make([]string, 0, len(h)/2)
	for i := 0; i+1 < len(h); i += 2 {
		pairs = append(pairs, h[i:i+2])
	}
	return strings.Join(pairs, ":")
}

var oidDomainComponent = asn1.ObjectIdentifier{0, 9, 2342, 19200300, 100, 1, 25}

// DetailsFromBody reads the subject, fingerprints and basic constraints from a certificate body, for
// certificates issued before those were stored in columns.
func DetailsFromBody(cert *x509.Certificate) (*Subject, *Fingerprints, *BasicConstraints) {
	subject := &Subject{CommonName: cert.Subject.CommonName}
	first := func(values []string) string {
		if len(values) == 0 {
			return ""
		}
		return values[0]
	}
	subject.Organization = first(cert.Subject.Organization)
	subject.OrganizationalUnit = first(cert.Subject.OrganizationalUnit)
	subject.Country = first(cert.Subject.Country)
	subject.State = first(cert.Subject.Province)
	subject.Locality = first(cert.Subject.Locality)
	for _, name := range cert.Subject.Names {
		if name.Type.Equal(oidDomainComponent) {
			if v, ok := name.Value.(string); ok {
				subject.DomainComponents = append(subject.DomainComponents, v)
			}
		}
	}
	sha256Sum := sha256.Sum256(cert.Raw)
	sha1Sum := sha1.Sum(cert.Raw) //nolint:gosec // see import
	fingerprints := &Fingerprints{Sha256: FormatFingerprint(sha256Sum[:]), Sha1: FormatFingerprint(sha1Sum[:])}
	var constraints *BasicConstraints
	if cert.BasicConstraintsValid {
		constraints = &BasicConstraints{IsCA: cert.IsCA}
		if cert.MaxPathLen > 0 || cert.MaxPathLenZero {
			pathLen := cert.MaxPathLen
			constraints.PathLength = &pathLen
		}
	}
	return subject, fingerprints, constraints
}

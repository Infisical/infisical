package x509util

import (
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"strings"
)

// CAConfig is the stored subject and path length an imported CA certificate must match.
type CAConfig struct {
	CommonName    string
	Organization  string
	OU            string
	Country       string
	Province      string
	Locality      string
	MaxPathLength *int
}

// ImportMismatches lists every way cert differs from cfg (validateImportedCertificate in TS);
// an empty result means it matches.
func ImportMismatches(cert *x509.Certificate, cfg CAConfig) []string {
	var mismatches []string
	var parts DNParts
	if name, err := NameFromDER(cert.RawSubject); err == nil {
		parts = name.Parts()
	}
	for _, c := range []struct{ label, expected, actual string }{
		{"Common Name (CN)", cfg.CommonName, parts.CommonName},
		{"Organization (O)", cfg.Organization, parts.Organization},
		{"Organizational Unit (OU)", cfg.OU, parts.OU},
		{"Country (C)", cfg.Country, parts.Country},
		{"State/Province (ST)", cfg.Province, parts.Province},
		{"Locality (L)", cfg.Locality, parts.Locality},
	} {
		if c.expected != "" && c.expected != c.actual {
			mismatches = append(mismatches, fmt.Sprintf("%s mismatch (expected '%s', got '%s')", c.label, c.expected, c.actual))
		}
	}
	if !cert.BasicConstraintsValid || !cert.IsCA {
		mismatches = append(mismatches, "Certificate is not a CA certificate (BasicConstraints CA flag is not set)")
	}
	if cfg.MaxPathLength != nil && *cfg.MaxPathLength >= 0 && cert.BasicConstraintsValid {
		hasLimit := cert.MaxPathLen > 0 || cert.MaxPathLenZero
		if !hasLimit || cert.MaxPathLen != *cfg.MaxPathLength {
			got := "unlimited"
			if hasLimit {
				got = fmt.Sprint(cert.MaxPathLen)
			}
			mismatches = append(mismatches, fmt.Sprintf("Path length mismatch (expected %d, got %s)", *cfg.MaxPathLength, got))
		}
	}
	return mismatches
}

// ImportMismatchMessage is the TS BadRequest message for a non-empty ImportMismatches result.
func ImportMismatchMessage(mismatches []string) string {
	return "Imported certificate does not match CA configuration: " + strings.Join(mismatches, "; ")
}

// PublicKeyFingerprint is the hex SHA-256 of the certificate's SubjectPublicKeyInfo.
func PublicKeyFingerprint(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return hex.EncodeToString(sum[:])
}

func HasSamePublicKey(a, b *x509.Certificate) bool {
	return string(a.RawSubjectPublicKeyInfo) == string(b.RawSubjectPublicKeyInfo)
}

// IsSameCertificateIdentity is true when both certificates name the same subject with the same key.
func IsSameCertificateIdentity(a, b *x509.Certificate) bool {
	return string(a.RawSubject) == string(b.RawSubject) && HasSamePublicKey(a, b)
}

package x509util

import (
	"crypto/x509"
	"encoding/pem"
	"errors"
	"regexp"
	"strings"
)

const (
	pemBeginCertificate = "-----BEGIN CERTIFICATE-----"
	pemEndCertificate   = "-----END CERTIFICATE-----"
)

var (
	//nolint:staticcheck // ST1005: the messages are the TS API error text clients see.
	ErrEmptyChain      = errors.New("Certificate chain is empty or undefined")
	ErrUnterminatedPEM = errors.New( //nolint:staticcheck // TS API error text
		"Malformed certificate chain: Found BEGIN marker without matching END marker")
	ErrNoCertificates = errors.New( //nolint:staticcheck // TS API error text
		"No valid certificates found in the chain")
	pemCertificateBlock = regexp.MustCompile(`-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----`)
)

// ExtractCertificatesFromChain splits a PEM chain into its certificate blocks, as text
// (extractX509CertFromChain in TS). The errors carry the TS BadRequest messages.
func ExtractCertificatesFromChain(chain string) ([]string, error) {
	if chain == "" {
		return nil, ErrEmptyChain
	}
	var out []string
	pos := 0
	for pos < len(chain) {
		start := strings.Index(chain[pos:], pemBeginCertificate)
		if start == -1 {
			break
		}
		start += pos
		end := strings.Index(chain[start:], pemEndCertificate)
		if end == -1 {
			return nil, ErrUnterminatedPEM
		}
		end = start + end + len(pemEndCertificate)
		out = append(out, chain[start:end])
		pos = end
	}
	if len(out) == 0 {
		return nil, ErrNoCertificates
	}
	return out, nil
}

// SplitPEMChain returns every well-formed certificate block in text.
func SplitPEMChain(text string) []string {
	return pemCertificateBlock.FindAllString(text, -1)
}

// ParsePEMCertificateChain parses every block of a PEM chain; ok is false when any block is not a certificate.
func ParsePEMCertificateChain(chain string) (certs []*x509.Certificate, ok bool) {
	blocks := SplitPEMChain(chain)
	if len(blocks) != strings.Count(chain, "-----BEGIN ") {
		return nil, false
	}
	for _, b := range blocks {
		c, err := ParseCertificatePEM(b)
		if err != nil {
			return nil, false
		}
		certs = append(certs, c)
	}
	return certs, true
}

// ParseCertificatePEM parses a single PEM certificate.
func ParseCertificatePEM(text string) (*x509.Certificate, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(text)))
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, errors.New("x509util: not a PEM certificate")
	}
	return x509.ParseCertificate(block.Bytes)
}

// CertificatePEM encodes DER as a PEM certificate with 64-column lines and a trailing newline,
// the form @peculiar/x509 toString("pem") prints.
func CertificatePEM(der []byte) string { return encodePEM("CERTIFICATE", der) }

func CSRPEM(der []byte) string { return encodePEM("CERTIFICATE REQUEST", der) }

func CRLPEM(der []byte) string { return encodePEM("X509 CRL", der) }

func encodePEM(blockType string, der []byte) string {
	return strings.TrimSuffix(string(pem.EncodeToMemory(&pem.Block{Type: blockType, Bytes: der})), "\n")
}

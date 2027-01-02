package x509util

import (
	"crypto/x509"
	"encoding/asn1"
	"encoding/pem"
	"strings"
)

// SignatureAlgorithmMismatchError is a certificate whose signed content names a different signature
// algorithm than its outer signature. Go's parser refuses it with a generic error; the TS API names it.
type SignatureAlgorithmMismatchError struct {
	Subject string
}

func (e *SignatureAlgorithmMismatchError) Error() string {
	return "Certificate '" + e.Subject + "' names a different signature algorithm inside its signed content than outside it, so its signature can't be trusted. Import the certificate exactly as its issuer produced it."
}

// signatureAlgorithmMismatch reports the subject of a DER certificate whose inner and outer signature
// algorithm identifiers differ.
func signatureAlgorithmMismatch(der []byte) (*SignatureAlgorithmMismatchError, bool) {
	var outer struct {
		TBS       asn1.RawValue
		Algorithm asn1.RawValue
		Signature asn1.BitString
	}
	if _, err := asn1.Unmarshal(der, &outer); err != nil {
		return nil, false
	}
	var fields []asn1.RawValue
	for rest := outer.TBS.Bytes; len(rest) > 0; {
		var field asn1.RawValue
		var err error
		if rest, err = asn1.Unmarshal(rest, &field); err != nil {
			return nil, false
		}
		fields = append(fields, field)
	}
	i := 0
	if len(fields) > 0 && fields[0].Class == asn1.ClassContextSpecific && fields[0].Tag == 0 {
		i = 1
	}
	const signatureField, subjectField = 1, 4
	if len(fields) <= i+subjectField || string(fields[i+signatureField].FullBytes) == string(outer.Algorithm.FullBytes) {
		return nil, false
	}
	subject := ""
	if name, err := NameFromDER(fields[i+subjectField].FullBytes); err == nil {
		subject = name.String()
	}
	return &SignatureAlgorithmMismatchError{Subject: subject}, true
}

// ParseCertificatePEMChecked parses a single PEM certificate, returning a *SignatureAlgorithmMismatchError
// when its inner and outer signature algorithms differ.
func ParseCertificatePEMChecked(text string) (*x509.Certificate, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(text)))
	if block != nil && block.Type == "CERTIFICATE" {
		if mismatch, ok := signatureAlgorithmMismatch(block.Bytes); ok {
			return nil, mismatch
		}
	}
	return ParseCertificatePEM(text)
}

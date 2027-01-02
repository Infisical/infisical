package pqc

import (
	"bytes"
	"context"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"fmt"
)

// BuildChain returns the path from a certificate to the furthest issuer found
// among candidates: the certificate first, each next entry the issuer of the
// one before. It stops at a self-signed certificate or when no candidate
// issued the last one, so a chain of one means no issuer was found.
//
// An issuer is a candidate whose subject is the certificate's issuer, whose
// subject key identifier matches the authority key identifier when both are
// present, and whose key verifies the signature. Validity dates, basic
// constraints and key usages are not checked, as in the TS backend's chain
// builder.
func BuildChain(ctx context.Context, certificateDER []byte, candidates [][]byte) ([][]byte, error) {
	chain := [][]byte{certificateDER}
	current := certificateDER
	for {
		issuer, err := findIssuer(ctx, current, candidates)
		if err != nil {
			return nil, err
		}
		if issuer == nil {
			return chain, nil
		}
		for _, link := range chain {
			if bytes.Equal(link, issuer) {
				return nil, errors.New("Cannot build a certificate chain. Circular dependency.") //nolint:staticcheck // message matches the TS backend
			}
		}
		chain = append(chain, issuer)
		current = issuer
	}
}

func findIssuer(ctx context.Context, certificateDER []byte, candidates [][]byte) ([]byte, error) {
	cert, err := x509.ParseCertificate(certificateDER)
	if err != nil {
		return nil, fmt.Errorf("parsing certificate: %w", err)
	}
	if sameName(cert.RawIssuer, cert.RawSubject) {
		selfSigned, err := VerifyCertificateSignature(ctx, certificateDER, cert.RawSubjectPublicKeyInfo)
		if err == nil && selfSigned {
			return nil, nil
		}
	}
	for _, candidateDER := range candidates {
		candidate, err := x509.ParseCertificate(candidateDER)
		if err != nil {
			return nil, fmt.Errorf("parsing candidate issuer certificate: %w", err)
		}
		if !sameName(candidate.RawSubject, cert.RawIssuer) {
			continue
		}
		if len(cert.AuthorityKeyId) > 0 && len(candidate.SubjectKeyId) > 0 && !bytes.Equal(cert.AuthorityKeyId, candidate.SubjectKeyId) {
			continue
		}
		// A candidate whose key cannot check this signature is not the issuer.
		if ok, err := VerifyCertificateSignature(ctx, certificateDER, candidate.RawSubjectPublicKeyInfo); err != nil || !ok {
			continue
		}
		return candidateDER, nil
	}
	return nil, nil
}

// sameName compares distinguished names by attribute types and values, so
// the same name in two string encodings (PrintableString, UTF8String) matches.
func sameName(a, b []byte) bool {
	if bytes.Equal(a, b) {
		return true
	}
	var left, right pkix.RDNSequence
	if rest, err := asn1.Unmarshal(a, &left); err != nil || len(rest) != 0 {
		return false
	}
	if rest, err := asn1.Unmarshal(b, &right); err != nil || len(rest) != 0 {
		return false
	}
	return left.String() == right.String()
}

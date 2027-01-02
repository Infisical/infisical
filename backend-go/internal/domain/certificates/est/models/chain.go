package models

import (
	"bytes"
	"crypto/x509"
	"encoding/pem"
)

// ParsePEMCertificates reads every CERTIFICATE block of a PEM chain, skipping blocks that do not parse.
func ParsePEMCertificates(chain string) []*x509.Certificate {
	var certs []*x509.Certificate
	rest := []byte(chain)
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			return certs
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		if cert, err := x509.ParseCertificate(block.Bytes); err == nil {
			certs = append(certs, cert)
		}
	}
}

// ChainIsValid reports whether every certificate after the leaf is used, in some order, to walk from the
// leaf up by issuer name and signature, as @peculiar/x509's chain builder does for the TS backend. Validity
// periods are not checked. A lone leaf is valid.
func ChainIsValid(leaf *x509.Certificate, pool []*x509.Certificate) bool {
	if len(pool) == 0 {
		return true
	}
	used := make([]bool, len(pool))
	current := leaf
	length := 1
	for !isSelfSigned(current) {
		next := -1
		for i, candidate := range pool {
			if used[i] || !bytes.Equal(candidate.RawSubject, current.RawIssuer) {
				continue
			}
			if candidate.CheckSignature(current.SignatureAlgorithm, current.RawTBSCertificate, current.Signature) == nil {
				next = i
				break
			}
		}
		if next < 0 {
			break
		}
		used[next] = true
		current = pool[next]
		length++
	}
	return length == len(pool)+1
}

func isSelfSigned(cert *x509.Certificate) bool {
	return bytes.Equal(cert.RawSubject, cert.RawIssuer) &&
		cert.CheckSignature(cert.SignatureAlgorithm, cert.RawTBSCertificate, cert.Signature) == nil
}

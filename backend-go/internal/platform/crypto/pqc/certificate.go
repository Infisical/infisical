package pqc

import (
	"context"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"fmt"
	"math/big"
	"time"
)

// CertificateTemplate is the content of an X.509 v3 certificate to be signed
// with a post-quantum key, which crypto/x509 cannot do. Names and the public
// key are DER so the issuer name is byte-identical to the issuing
// certificate's subject.
type CertificateTemplate struct {
	SerialNumber *big.Int
	RawIssuer    []byte
	RawSubject   []byte
	NotBefore    time.Time
	NotAfter     time.Time
	// PublicKeySPKI is the subject's key; it may be classical.
	PublicKeySPKI []byte
	Extensions    []pkix.Extension
}

type validity struct {
	NotBefore, NotAfter time.Time
}

type tbsCertificate struct {
	Version            int `asn1:"explicit,tag:0"`
	SerialNumber       *big.Int
	SignatureAlgorithm algorithmIdentifier
	Issuer             asn1.RawValue
	Validity           validity
	Subject            asn1.RawValue
	PublicKey          asn1.RawValue
	Extensions         []pkix.Extension `asn1:"omitempty,explicit,tag:3"`
}

type certificate struct {
	TBSCertificate     asn1.RawValue
	SignatureAlgorithm algorithmIdentifier
	Signature          asn1.BitString
}

// CreateCertificate returns the DER of the certificate described by template,
// signed by a PQC private key. The signature algorithm is the key's.
func CreateCertificate(ctx context.Context, template *CertificateTemplate, signer Key) ([]byte, error) {
	if !signer.Private {
		return nil, errors.New("cannot sign a certificate with a PQC public key")
	}
	oid, ok := NameToOID(signer.Algorithm)
	if !ok {
		return nil, fmt.Errorf("Unknown PQC algorithm: %s", signer.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
	algorithm, err := parseOID(oid)
	if err != nil {
		return nil, err
	}
	if template.SerialNumber == nil || template.SerialNumber.Sign() < 0 {
		return nil, errors.New("certificate serial number must be a non-negative integer")
	}
	for name, der := range map[string][]byte{
		"issuer": template.RawIssuer, "subject": template.RawSubject, "public key": template.PublicKeySPKI,
	} {
		if rest, err := asn1.Unmarshal(der, new(asn1.RawValue)); err != nil || len(rest) != 0 {
			return nil, fmt.Errorf("certificate %s is not a single DER value", name)
		}
	}

	signatureAlgorithm := algorithmIdentifier{Algorithm: algorithm}
	tbs, err := asn1.Marshal(tbsCertificate{
		Version:            2,
		SerialNumber:       template.SerialNumber,
		SignatureAlgorithm: signatureAlgorithm,
		Issuer:             asn1.RawValue{FullBytes: template.RawIssuer},
		Validity:           validity{NotBefore: template.NotBefore.UTC(), NotAfter: template.NotAfter.UTC()},
		Subject:            asn1.RawValue{FullBytes: template.RawSubject},
		PublicKey:          asn1.RawValue{FullBytes: template.PublicKeySPKI},
		Extensions:         template.Extensions,
	})
	if err != nil {
		return nil, fmt.Errorf("encoding TBSCertificate: %w", err)
	}
	signature, err := signer.Sign(ctx, tbs)
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(certificate{
		TBSCertificate:     asn1.RawValue{FullBytes: tbs},
		SignatureAlgorithm: signatureAlgorithm,
		Signature:          asn1.BitString{Bytes: signature, BitLength: len(signature) * 8},
	})
}

// VerifyCertificateSignature reports whether the certificate was signed by
// the private half of publicKeySPKI. The algorithm the certificate claims
// must be the key's own: a signature relabelled as another algorithm, or
// checked against a classical key, never verifies. Certificates with a
// classical signature algorithm are an error; crypto/x509 verifies those.
func VerifyCertificateSignature(ctx context.Context, certificateDER, publicKeySPKI []byte) (bool, error) {
	var cert certificate
	if rest, err := asn1.Unmarshal(certificateDER, &cert); err != nil || len(rest) != 0 {
		return false, errors.New("parsing certificate: not a single DER certificate")
	}
	claimed, ok := OIDToName(cert.SignatureAlgorithm.Algorithm.String())
	if !ok {
		return false, fmt.Errorf("certificate signature algorithm %s is not post-quantum", cert.SignatureAlgorithm.Algorithm)
	}
	key, err := ImportPublicKey(publicKeySPKI, "")
	if err != nil {
		return false, err
	}
	return key.Verify(ctx, claimed, cert.Signature.RightAlign(), cert.TBSCertificate.FullBytes)
}

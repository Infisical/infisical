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

// CertificateTemplate is the content of an X.509 v3 certificate whose
// signing key or subject key is post-quantum, which crypto/x509 cannot
// encode. Names and the public key are DER so the issuer name is
// byte-identical to the issuing certificate's subject.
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

type signedStructure struct {
	ToBeSigned         asn1.RawValue
	SignatureAlgorithm algorithmIdentifier
	Signature          asn1.BitString
}

// CreateCertificate returns the DER of the certificate described by
// template, signed by a post-quantum Key or a ClassicalSigner. The signature
// algorithm is the signer's.
func CreateCertificate(ctx context.Context, template *CertificateTemplate, signer Signer) ([]byte, error) {
	signatureAlgorithm, err := signer.signatureAlgorithm()
	if err != nil {
		return nil, err
	}
	if template.SerialNumber == nil || template.SerialNumber.Sign() < 0 {
		return nil, errors.New("certificate serial number must be a non-negative integer")
	}
	for name, der := range map[string][]byte{
		"issuer": template.RawIssuer, "subject": template.RawSubject, "public key": template.PublicKeySPKI,
	} {
		if !isSingleDERValue(der) {
			return nil, fmt.Errorf("certificate %s is not a single DER value", name)
		}
	}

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
	return signAndWrap(ctx, tbs, &signatureAlgorithm, signer)
}

func isSingleDERValue(der []byte) bool {
	rest, err := asn1.Unmarshal(der, new(asn1.RawValue))
	return err == nil && len(rest) == 0
}

// signAndWrap builds the SEQUENCE { toBeSigned, signatureAlgorithm, signature }
// that certificates and certificate requests share.
func signAndWrap(ctx context.Context, toBeSigned []byte, signatureAlgorithm *algorithmIdentifier, signer Signer) ([]byte, error) {
	signature, err := signer.Sign(ctx, toBeSigned)
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(signedStructure{
		ToBeSigned:         asn1.RawValue{FullBytes: toBeSigned},
		SignatureAlgorithm: *signatureAlgorithm,
		Signature:          asn1.BitString{Bytes: signature, BitLength: len(signature) * 8},
	})
}

// VerifyCertificateSignature reports whether the certificate was signed by
// the private half of publicKeySPKI, for post-quantum and classical
// signatures alike. The algorithm the certificate claims must be the key's
// own: a signature relabelled as another algorithm never verifies.
func VerifyCertificateSignature(ctx context.Context, certificateDER, publicKeySPKI []byte) (bool, error) {
	var cert signedStructure
	if rest, err := asn1.Unmarshal(certificateDER, &cert); err != nil || len(rest) != 0 {
		return false, errors.New("parsing certificate: not a single DER certificate")
	}
	return verifySignature(ctx, &cert.SignatureAlgorithm, cert.ToBeSigned.FullBytes, cert.Signature.RightAlign(), publicKeySPKI)
}

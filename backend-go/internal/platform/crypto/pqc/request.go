package pqc

import (
	"context"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"fmt"
)

// CertificateRequestTemplate is the content of a PKCS#10 certificate request.
// The signer must hold the private half of PublicKeySPKI: the signature is
// the requester's proof of possession.
type CertificateRequestTemplate struct {
	RawSubject    []byte
	PublicKeySPKI []byte
	// Extensions are carried in an extensionRequest attribute.
	Extensions []pkix.Extension
}

var oidExtensionRequest = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 14}

type requestAttribute struct {
	Type   asn1.ObjectIdentifier
	Values []asn1.RawValue `asn1:"set"`
}

type certificationRequestInfo struct {
	Version    int
	Subject    asn1.RawValue
	PublicKey  asn1.RawValue
	Attributes []requestAttribute `asn1:"tag:0,set"`
}

// CreateCertificateRequest returns the DER of a PKCS#10 request signed by a
// post-quantum Key or a ClassicalSigner.
func CreateCertificateRequest(ctx context.Context, template *CertificateRequestTemplate, signer Signer) ([]byte, error) {
	signatureAlgorithm, err := signer.signatureAlgorithm()
	if err != nil {
		return nil, err
	}
	for name, der := range map[string][]byte{"subject": template.RawSubject, "public key": template.PublicKeySPKI} {
		if !isSingleDERValue(der) {
			return nil, fmt.Errorf("certificate request %s is not a single DER value", name)
		}
	}

	info := certificationRequestInfo{
		Subject:    asn1.RawValue{FullBytes: template.RawSubject},
		PublicKey:  asn1.RawValue{FullBytes: template.PublicKeySPKI},
		Attributes: []requestAttribute{},
	}
	if len(template.Extensions) > 0 {
		extensions, err := asn1.Marshal(template.Extensions)
		if err != nil {
			return nil, fmt.Errorf("encoding requested extensions: %w", err)
		}
		info.Attributes = append(info.Attributes, requestAttribute{
			Type:   oidExtensionRequest,
			Values: []asn1.RawValue{{FullBytes: extensions}},
		})
	}
	toBeSigned, err := asn1.Marshal(info)
	if err != nil {
		return nil, fmt.Errorf("encoding CertificationRequestInfo: %w", err)
	}
	return signAndWrap(ctx, toBeSigned, &signatureAlgorithm, signer)
}

// CertificateRequest is the part of a PKCS#10 request an issuer copies into
// the certificate. crypto/x509.ParseCertificateRequest reads the subject and
// attributes of the same DER but reports a post-quantum key as unknown.
type CertificateRequest struct {
	RawSubject    []byte
	PublicKeySPKI []byte
	Extensions    []pkix.Extension
}

// ParseCertificateRequest reads a PKCS#10 request without checking its
// signature; see VerifyCertificateRequestSignature.
func ParseCertificateRequest(requestDER []byte) (*CertificateRequest, error) {
	info, _, err := parseRequest(requestDER)
	if err != nil {
		return nil, err
	}
	request := &CertificateRequest{RawSubject: info.Subject.FullBytes, PublicKeySPKI: info.PublicKey.FullBytes}
	for _, attribute := range info.Attributes {
		if !attribute.Type.Equal(oidExtensionRequest) || len(attribute.Values) == 0 {
			continue
		}
		if rest, err := asn1.Unmarshal(attribute.Values[0].FullBytes, &request.Extensions); err != nil || len(rest) != 0 {
			return nil, errors.New("parsing certificate request: malformed extension request")
		}
	}
	return request, nil
}

func parseRequest(requestDER []byte) (certificationRequestInfo, signedStructure, error) {
	malformed := errors.New("parsing certificate request: not a single DER PKCS#10 request")
	var outer signedStructure
	if rest, err := asn1.Unmarshal(requestDER, &outer); err != nil || len(rest) != 0 {
		return certificationRequestInfo{}, signedStructure{}, malformed
	}
	var info certificationRequestInfo
	if rest, err := asn1.Unmarshal(outer.ToBeSigned.FullBytes, &info); err != nil || len(rest) != 0 {
		return certificationRequestInfo{}, signedStructure{}, malformed
	}
	return info, outer, nil
}

// VerifyCertificateRequestSignature reports whether the request is signed by
// the private half of the public key it carries.
func VerifyCertificateRequestSignature(ctx context.Context, requestDER []byte) (bool, error) {
	info, outer, err := parseRequest(requestDER)
	if err != nil {
		return false, err
	}
	return verifySignature(ctx, &outer.SignatureAlgorithm, outer.ToBeSigned.FullBytes, outer.Signature.RightAlign(), info.PublicKey.FullBytes)
}

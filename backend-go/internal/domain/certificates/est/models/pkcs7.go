package models

import (
	"encoding/asn1"
	"encoding/base64"
	"strings"
)

var (
	oidSignedData = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 2}
	oidData       = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 1}
)

type encapsulatedContentInfo struct {
	ContentType asn1.ObjectIdentifier
}

type degenerateSignedData struct {
	Version          int
	DigestAlgorithms asn1.RawValue
	EncapContentInfo encapsulatedContentInfo
	Certificates     asn1.RawValue
	SignerInfos      asn1.RawValue
}

type contentInfo struct {
	ContentType asn1.ObjectIdentifier
	Content     asn1.RawValue
}

// CertsOnlyPKCS7 encodes DER certificates as a degenerate PKCS#7 SignedData (no signers), the certs-only body
// EST answers with. Version 0 and the empty sets match what pkijs writes for the TS backend.
func CertsOnlyPKCS7(certificates [][]byte) ([]byte, error) {
	emptySet := asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagSet, IsCompound: true, Bytes: []byte{}}
	var certBytes []byte
	for _, der := range certificates {
		certBytes = append(certBytes, der...)
	}
	signed, err := asn1.Marshal(degenerateSignedData{
		Version:          0,
		DigestAlgorithms: emptySet,
		EncapContentInfo: encapsulatedContentInfo{ContentType: oidData},
		Certificates:     asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: certBytes},
		SignerInfos:      emptySet,
	})
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(contentInfo{
		ContentType: oidSignedData,
		Content:     asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: signed},
	})
}

// Base64Lines is base64 with a line break after every 64 characters, which curl-based EST clients expect.
func Base64Lines(der []byte) string {
	encoded := base64.StdEncoding.EncodeToString(der)
	var b strings.Builder
	for len(encoded) >= 64 {
		b.WriteString(encoded[:64])
		b.WriteByte('\n')
		encoded = encoded[64:]
	}
	b.WriteString(encoded)
	return b.String()
}

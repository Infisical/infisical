package pki

import (
	"crypto/x509/pkix"
	"encoding/asn1"
	"testing"

	"github.com/stretchr/testify/require"
)

var (
	oidCommonName     = asn1.ObjectIdentifier{2, 5, 4, 3}
	oidSubjectAltName = asn1.ObjectIdentifier{2, 5, 29, 17}
)

// CommonNames is a subject's extra names holding one common name per value, in order, for
// a CSR whose subject repeats CN. pkix.Name drops its CommonName when ExtraNames has one,
// so every common name goes here.
func CommonNames(values ...string) []pkix.AttributeTypeAndValue {
	out := make([]pkix.AttributeTypeAndValue, 0, len(values))
	for _, v := range values {
		out = append(out, pkix.AttributeTypeAndValue{Type: oidCommonName, Value: v})
	}
	return out
}

// RawDNSNames is a subjectAltName extension carrying each DNS name's bytes as they are,
// as openssl writes a UTF-8 name into the IA5String. Go's x509 refuses to encode a
// non-ASCII DNS name, so a CSR holding one is built with this as an extra extension.
func RawDNSNames(tt *testing.T, names ...string) pkix.Extension {
	tt.Helper()
	general := make([]asn1.RawValue, 0, len(names))
	for _, n := range names {
		general = append(general, asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 2, Bytes: []byte(n)})
	}
	value, err := asn1.Marshal(general)
	require.NoError(tt, err)
	return pkix.Extension{Id: oidSubjectAltName, Value: value}
}

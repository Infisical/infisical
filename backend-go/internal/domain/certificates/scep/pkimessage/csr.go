package pkimessage

import "encoding/asn1"

var oidChallengePassword = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 7}

type tbsCSR struct {
	Version    int
	Subject    asn1.RawValue
	PublicKey  asn1.RawValue
	Attributes asn1.RawValue `asn1:"optional,tag:0"`
}

// ChallengePassword returns the PKCS#9 challengePassword attribute of a CSR, or "" when it has none. Go's
// x509.CertificateRequest drops attributes that are not extension requests, so the TBS is read directly.
func ChallengePassword(rawTBSCertificateRequest []byte) string {
	var tbs tbsCSR
	if _, err := asn1.Unmarshal(rawTBSCertificateRequest, &tbs); err != nil {
		return ""
	}
	attrs, err := parseAttributes(tbs.Attributes.Bytes)
	if err != nil {
		return ""
	}
	value := attrs.first(oidChallengePassword)
	if value == nil {
		return ""
	}
	var password string
	if _, err := asn1.Unmarshal(value.FullBytes, &password); err != nil {
		return string(value.Bytes)
	}
	return password
}

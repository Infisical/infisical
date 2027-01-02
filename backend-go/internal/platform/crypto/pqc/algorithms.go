// Package pqc names the post-quantum certificate key algorithms (ML-DSA,
// SLH-DSA and the composite ML-DSA signatures), maps them to their OIDs, and
// encodes their keys.
//
// Algorithm names double as the PQC OpenSSL algorithm names and as the key
// algorithm values stored on certificates.
package pqc

import (
	"encoding/asn1"
	"encoding/pem"
	"errors"
	"strings"
)

const (
	MLDSA44 = "ML-DSA-44"
	MLDSA65 = "ML-DSA-65"
	MLDSA87 = "ML-DSA-87"
)

// OIDs per RFC 9881 (ML-DSA) and FIPS 205 (SLH-DSA).
var oidByName = map[string]string{
	MLDSA44:              "2.16.840.1.101.3.4.3.17",
	MLDSA65:              "2.16.840.1.101.3.4.3.18",
	MLDSA87:              "2.16.840.1.101.3.4.3.19",
	"SLH-DSA-SHA2-128s":  "2.16.840.1.101.3.4.3.20",
	"SLH-DSA-SHA2-128f":  "2.16.840.1.101.3.4.3.21",
	"SLH-DSA-SHA2-192s":  "2.16.840.1.101.3.4.3.22",
	"SLH-DSA-SHA2-192f":  "2.16.840.1.101.3.4.3.23",
	"SLH-DSA-SHA2-256s":  "2.16.840.1.101.3.4.3.24",
	"SLH-DSA-SHA2-256f":  "2.16.840.1.101.3.4.3.25",
	"SLH-DSA-SHAKE-128s": "2.16.840.1.101.3.4.3.26",
	"SLH-DSA-SHAKE-128f": "2.16.840.1.101.3.4.3.27",
	"SLH-DSA-SHAKE-192s": "2.16.840.1.101.3.4.3.28",
	"SLH-DSA-SHAKE-192f": "2.16.840.1.101.3.4.3.29",
	"SLH-DSA-SHAKE-256s": "2.16.840.1.101.3.4.3.30",
	"SLH-DSA-SHAKE-256f": "2.16.840.1.101.3.4.3.31",
}

var nameByOID = map[string]string{}

func init() {
	for _, combination := range Combinations {
		oidByName[combination.Algorithm] = combination.OID
	}
	for name, oid := range oidByName {
		nameByOID[oid] = name
	}
}

// IsAlgorithm reports whether a certificate key algorithm is post-quantum.
func IsAlgorithm(keyAlgorithm string) bool {
	_, ok := oidByName[keyAlgorithm]
	return ok
}

func OIDToName(oid string) (string, bool) {
	name, ok := nameByOID[oid]
	return name, ok
}

func NameToOID(name string) (string, bool) {
	oid, ok := oidByName[name]
	return oid, ok
}

// PQC algorithm identifiers carry no parameters (RFC 9881).
type algorithmIdentifier struct {
	Algorithm  asn1.ObjectIdentifier
	Parameters asn1.RawValue `asn1:"optional"`
}

type privateKeyInfo struct {
	Version    int
	Algorithm  algorithmIdentifier
	PrivateKey []byte
}

type subjectPublicKeyInfo struct {
	Algorithm algorithmIdentifier
	PublicKey asn1.BitString
}

func parseOID(oid string) (asn1.ObjectIdentifier, error) {
	var out asn1.ObjectIdentifier
	for _, arc := range strings.Split(oid, ".") {
		n := 0
		if arc == "" {
			return nil, errors.New("malformed OID " + oid)
		}
		for _, c := range arc {
			if c < '0' || c > '9' {
				return nil, errors.New("malformed OID " + oid)
			}
			n = n*10 + int(c-'0')
		}
		out = append(out, n)
	}
	return out, nil
}

// EncodePKCS8 wraps a raw private key in a version 0 PKCS#8 structure.
func EncodePKCS8(oid string, rawPrivateKey []byte) ([]byte, error) {
	algorithm, err := parseOID(oid)
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(privateKeyInfo{Algorithm: algorithmIdentifier{Algorithm: algorithm}, PrivateKey: rawPrivateKey})
}

// EncodeSPKI wraps a raw public key in a SubjectPublicKeyInfo.
func EncodeSPKI(oid string, rawPublicKey []byte) ([]byte, error) {
	algorithm, err := parseOID(oid)
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(subjectPublicKeyInfo{
		Algorithm: algorithmIdentifier{Algorithm: algorithm},
		PublicKey: asn1.BitString{Bytes: rawPublicKey, BitLength: len(rawPublicKey) * 8},
	})
}

func parseSPKI(der []byte) (subjectPublicKeyInfo, error) {
	var spki subjectPublicKeyInfo
	rest, err := asn1.Unmarshal(der, &spki)
	if err != nil {
		return subjectPublicKeyInfo{}, err
	}
	if len(rest) != 0 {
		return subjectPublicKeyInfo{}, errors.New("trailing data after SubjectPublicKeyInfo")
	}
	return spki, nil
}

// RawKeyFromSPKI returns the subjectPublicKey bytes of any SPKI.
func RawKeyFromSPKI(der []byte) ([]byte, error) {
	spki, err := parseSPKI(der)
	if err != nil {
		return nil, err
	}
	return spki.PublicKey.RightAlign(), nil
}

// SPKIAlgorithm names the PQC algorithm of a public key; ok is false for
// classical keys and for bytes that are not an SPKI.
func SPKIAlgorithm(der []byte) (name string, ok bool) {
	spki, err := parseSPKI(der)
	if err != nil {
		return "", false
	}
	return OIDToName(spki.Algorithm.Algorithm.String())
}

// PEM encodes a PKCS#8 private key or SPKI public key without a trailing
// newline, the form stored on certificate records.
func PEM(der []byte, private bool) string {
	blockType := "PUBLIC KEY"
	if private {
		blockType = "PRIVATE KEY"
	}
	return strings.TrimSuffix(string(pem.EncodeToMemory(&pem.Block{Type: blockType, Bytes: der})), "\n")
}

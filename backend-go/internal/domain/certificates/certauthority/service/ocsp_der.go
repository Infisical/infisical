package service

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/hex"
	"fmt"
	"strings"
	"time"
)

// OcspResponseStatus is the OCSPResponseStatus ENUMERATED of RFC 6960.
type OcspResponseStatus int

const (
	OcspSuccessful       OcspResponseStatus = 0
	OcspMalformedRequest OcspResponseStatus = 1
	OcspInternalError    OcspResponseStatus = 2
	OcspTryLater         OcspResponseStatus = 3
	OcspUnauthorized     OcspResponseStatus = 6
)

const (
	OcspMaxRequestBytes         = 16 * 1024
	ocspMaxCertIDsPerRequest    = 32
	ocspMaxSerialHexLength      = 42
	ocspMaxNonceBytes           = 32
	ocspResponseValidity        = time.Hour
	ocspUnknownResponseValidity = time.Minute
	storedSerialHexLength       = 40
)

var (
	oidOcspBasic = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 48, 1, 1}
	oidOcspNonce = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 48, 1, 2}

	ocspHashByOID = map[string]crypto.Hash{
		"1.3.14.3.2.26":          crypto.SHA1,
		"2.16.840.1.101.3.4.2.1": crypto.SHA256,
		"2.16.840.1.101.3.4.2.2": crypto.SHA384,
		"2.16.840.1.101.3.4.2.3": crypto.SHA512,
	}
)

type ocspCertID struct {
	HashAlgorithm  pkix.AlgorithmIdentifier
	IssuerNameHash []byte
	IssuerKeyHash  []byte
	SerialNumber   asn1.RawValue
}

type ocspSingleRequest struct {
	Cert       ocspCertID
	Extensions asn1.RawValue `asn1:"optional,explicit,tag:0"`
}

type ocspTBSRequest struct {
	Version       int           `asn1:"optional,explicit,default:0,tag:0"`
	RequestorName asn1.RawValue `asn1:"optional,explicit,tag:1"`
	RequestList   []ocspSingleRequest
	Extensions    []pkix.Extension `asn1:"optional,explicit,tag:2"`
}

type ocspRequestDER struct {
	TBS       ocspTBSRequest
	Signature asn1.RawValue `asn1:"optional,explicit,tag:0"`
}

// ocspRequestEntry is one CertID; SerialNumber is the raw hex with leading zeros stripped.
type ocspRequestEntry struct {
	HashOID         string
	IssuerNameHash  []byte
	IssuerKeyHash   []byte
	RawSerialNumber string
	SerialNumber    string
}

type ocspRequest struct {
	Entries []ocspRequestEntry
	Nonce   []byte
}

func normalizeSerialNumber(h string) string {
	out := strings.ToLower(h)
	for len(out) > 1 && out[0] == '0' {
		out = out[1:]
	}
	return out
}

// parseOcspRequest returns nil for anything the responder answers with malformedRequest.
func parseOcspRequest(der []byte) *ocspRequest {
	var req ocspRequestDER
	if rest, err := asn1.Unmarshal(der, &req); err != nil || len(rest) > 0 {
		return nil
	}
	list := req.TBS.RequestList
	if len(list) == 0 || len(list) > ocspMaxCertIDsPerRequest {
		return nil
	}
	out := &ocspRequest{}
	for _, item := range list {
		oid := item.Cert.HashAlgorithm.Algorithm.String()
		if _, ok := ocspHashByOID[oid]; !ok {
			return nil
		}
		if item.Cert.SerialNumber.Tag != asn1.TagInteger || item.Cert.SerialNumber.Class != asn1.ClassUniversal {
			return nil
		}
		raw := hex.EncodeToString(item.Cert.SerialNumber.Bytes)
		if raw == "" || len(raw) > ocspMaxSerialHexLength {
			return nil
		}
		out.Entries = append(out.Entries, ocspRequestEntry{
			HashOID: oid, IssuerNameHash: item.Cert.IssuerNameHash, IssuerKeyHash: item.Cert.IssuerKeyHash,
			RawSerialNumber: raw, SerialNumber: normalizeSerialNumber(raw),
		})
	}
	for _, ext := range req.TBS.Extensions {
		if !ext.Id.Equal(oidOcspNonce) {
			continue
		}
		var nonce []byte
		if rest, err := asn1.Unmarshal(ext.Value, &nonce); err != nil || len(rest) > 0 {
			return nil
		}
		if len(nonce) == 0 || len(nonce) > ocspMaxNonceBytes {
			return nil
		}
		out.Nonce = nonce
		break
	}
	return out
}

// BuildOcspErrorResponse is an unsigned OCSPResponse carrying only status.
func BuildOcspErrorResponse(status OcspResponseStatus) []byte {
	der, _ := asn1.Marshal(struct{ Status asn1.Enumerated }{asn1.Enumerated(status)})
	return der
}

// ocspIdentifiers are the CertID issuer hashes of a CA certificate for one hash algorithm.
func ocspIdentifiers(caCert *x509.Certificate, hashOID string) (nameHash, keyHash []byte, ok bool) {
	h, known := ocspHashByOID[hashOID]
	if !known {
		return nil, nil, false
	}
	var spki struct {
		Algorithm pkix.AlgorithmIdentifier
		PublicKey asn1.BitString
	}
	if _, err := asn1.Unmarshal(caCert.RawSubjectPublicKeyInfo, &spki); err != nil {
		return nil, nil, false
	}
	nh := h.New()
	nh.Write(caCert.RawSubject)
	kh := h.New()
	kh.Write(spki.PublicKey.Bytes)
	return nh.Sum(nil), kh.Sum(nil), true
}

type ocspCertState int

const (
	ocspGood ocspCertState = iota
	ocspRevoked
	ocspUnknown
)

type ocspCertStatus struct {
	State     ocspCertState
	RevokedAt time.Time
	Reason    *int
}

type ocspStatusEntry struct {
	Entry  ocspRequestEntry
	Status ocspCertStatus
}

func minimalSerialBytes(h string) []byte {
	if len(h)%2 == 1 {
		h = "0" + h
	}
	b, _ := hex.DecodeString(h)
	for len(b) > 1 && b[0] == 0 {
		b = b[1:]
	}
	if len(b) > 0 && b[0]&0x80 != 0 {
		b = append([]byte{0}, b...)
	}
	return b
}

func ocspSignatureAlgorithm(signer crypto.Signer, caCert *x509.Certificate) (pkix.AlgorithmIdentifier, crypto.Hash, error) {
	null := asn1.RawValue{Tag: asn1.TagNull}
	switch pub := signer.Public().(type) {
	case *rsa.PublicKey:
		return pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 11}, Parameters: null}, crypto.SHA256, nil
	case *ecdsa.PublicKey:
		switch pub.Curve.Params().BitSize {
		case 384:
			return pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 3}}, crypto.SHA384, nil
		case 521:
			return pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 4}}, crypto.SHA512, nil
		default:
			return pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 2}}, crypto.SHA256, nil
		}
	}
	return pkix.AlgorithmIdentifier{}, 0, fmt.Errorf("certauthority: OCSP responses cannot be signed with the key of CA certificate %q", caCert.Subject.String())
}

type ocspSingleResponse struct {
	CertID     ocspCertID
	Status     asn1.RawValue
	ThisUpdate time.Time `asn1:"generalized"`
	NextUpdate time.Time `asn1:"generalized,explicit,tag:0"`
}

type ocspResponseData struct {
	ResponderID asn1.RawValue
	ProducedAt  time.Time `asn1:"generalized"`
	Responses   []ocspSingleResponse
	Extensions  []pkix.Extension `asn1:"optional,explicit,tag:1"`
}

type ocspBasicResponse struct {
	TBS                asn1.RawValue
	SignatureAlgorithm pkix.AlgorithmIdentifier
	Signature          asn1.BitString
	Certificates       []asn1.RawValue `asn1:"explicit,tag:0"`
}

type ocspResponseBytes struct {
	ResponseType asn1.ObjectIdentifier
	Response     []byte
}

type ocspResponseDER struct {
	Status        asn1.Enumerated
	ResponseBytes ocspResponseBytes `asn1:"explicit,tag:0"`
}

func ocspCertStatusDER(s ocspCertStatus) (asn1.RawValue, error) {
	switch s.State {
	case ocspGood:
		return asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0}, nil
	case ocspRevoked:
		type revokedInfo struct {
			RevocationTime time.Time       `asn1:"generalized"`
			Reason         asn1.Enumerated `asn1:"optional,explicit,tag:0"`
		}
		var inner []byte
		var err error
		at := s.RevokedAt.UTC().Truncate(time.Second)
		if s.Reason != nil {
			inner, err = asn1.Marshal(revokedInfo{RevocationTime: at, Reason: asn1.Enumerated(*s.Reason)})
		} else {
			inner, err = asn1.Marshal(struct {
				RevocationTime time.Time `asn1:"generalized"`
			}{at})
		}
		if err != nil {
			return asn1.RawValue{}, err
		}
		var seq asn1.RawValue
		if _, err := asn1.Unmarshal(inner, &seq); err != nil {
			return asn1.RawValue{}, err
		}
		return asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 1, IsCompound: true, Bytes: seq.Bytes}, nil
	default:
		return asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 2}, nil
	}
}

// buildSignedOcspResponse signs a BasicOCSPResponse by the CA's name, carrying the CA certificate.
func buildSignedOcspResponse(signer crypto.Signer, caCert *x509.Certificate, statuses []ocspStatusEntry, nonce []byte, thisUpdate, nextUpdate time.Time) ([]byte, error) {
	sigAlg, hash, err := ocspSignatureAlgorithm(signer, caCert)
	if err != nil {
		return nil, err
	}
	data := ocspResponseData{
		ResponderID: asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 1, IsCompound: true, Bytes: caCert.RawSubject},
		ProducedAt:  thisUpdate,
	}
	for _, s := range statuses {
		status, err := ocspCertStatusDER(s.Status)
		if err != nil {
			return nil, err
		}
		data.Responses = append(data.Responses, ocspSingleResponse{
			CertID: ocspCertID{
				HashAlgorithm:  pkix.AlgorithmIdentifier{Algorithm: mustOID(s.Entry.HashOID), Parameters: asn1.RawValue{Tag: asn1.TagNull}},
				IssuerNameHash: s.Entry.IssuerNameHash, IssuerKeyHash: s.Entry.IssuerKeyHash,
				SerialNumber: asn1.RawValue{Tag: asn1.TagInteger, Bytes: minimalSerialBytes(s.Entry.SerialNumber)},
			},
			Status: status, ThisUpdate: thisUpdate, NextUpdate: nextUpdate,
		})
	}
	if nonce != nil {
		value, err := asn1.Marshal(nonce)
		if err != nil {
			return nil, err
		}
		data.Extensions = []pkix.Extension{{Id: oidOcspNonce, Value: value}}
	}
	tbs, err := asn1.Marshal(data)
	if err != nil {
		return nil, err
	}
	digest := hash.New()
	digest.Write(tbs)
	signature, err := signer.Sign(rand.Reader, digest.Sum(nil), hash)
	if err != nil {
		return nil, err
	}
	basic, err := asn1.Marshal(ocspBasicResponse{
		TBS: asn1.RawValue{FullBytes: tbs}, SignatureAlgorithm: sigAlg,
		Signature:    asn1.BitString{Bytes: signature, BitLength: len(signature) * 8},
		Certificates: []asn1.RawValue{{FullBytes: caCert.Raw}},
	})
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(ocspResponseDER{Status: asn1.Enumerated(OcspSuccessful), ResponseBytes: ocspResponseBytes{ResponseType: oidOcspBasic, Response: basic}})
}

func mustOID(s string) asn1.ObjectIdentifier {
	var oid asn1.ObjectIdentifier
	for _, part := range strings.Split(s, ".") {
		var n int
		fmt.Sscanf(part, "%d", &n)
		oid = append(oid, n)
	}
	return oid
}

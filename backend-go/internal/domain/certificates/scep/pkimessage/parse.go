// Package pkimessage reads SCEP pkiMessages (RFC 8894: a CMS SignedData whose content is an EnvelopedData
// addressed to the RA certificate) and builds the signed CertRep replies. It only handles DER, which every
// SCEP client in use sends.
package pkimessage

import (
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/subtle"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"math/big"

	"github.com/infisical/api/internal/platform/errutil"
)

// MessageType is the SCEP messageType attribute.
type MessageType string

const (
	MessageCertRep        MessageType = "3"
	MessageRenewalReq     MessageType = "17"
	MessagePKCSReq        MessageType = "19"
	MessageGetCertInitial MessageType = "20"
)

// Request is a verified SCEP request. CSR is set for PKCSReq and RenewalReq only.
type Request struct {
	Type              MessageType
	TransactionID     string
	SenderNonce       []byte
	SignerCertificate *x509.Certificate
	CSR               []byte
	ClientCipherOID   string
}

// ReplyTo addresses a CertRep to the client that sent req.
func (r *Request) ReplyTo() Recipient {
	return Recipient{
		TransactionID:  r.TransactionID,
		RecipientNonce: r.SenderNonce,
		Certificate:    r.SignerCertificate,
		CipherOID:      r.ClientCipherOID,
	}
}

type contentInfo struct {
	ContentType asn1.ObjectIdentifier
	Content     asn1.RawValue `asn1:"optional,tag:0"`
}

type signedData struct {
	Version          int
	DigestAlgorithms asn1.RawValue
	EncapContentInfo encapContentInfo
	Certificates     asn1.RawValue `asn1:"optional,tag:0"`
	CRLs             asn1.RawValue `asn1:"optional,tag:1"`
	SignerInfos      asn1.RawValue
}

type encapContentInfo struct {
	EContentType asn1.ObjectIdentifier
	EContent     asn1.RawValue `asn1:"optional,tag:0"`
}

type signerInfo struct {
	Version            int
	SID                asn1.RawValue
	DigestAlgorithm    pkix.AlgorithmIdentifier
	SignedAttrs        asn1.RawValue `asn1:"optional,tag:0"`
	SignatureAlgorithm pkix.AlgorithmIdentifier
	Signature          []byte
	UnsignedAttrs      asn1.RawValue `asn1:"optional,tag:1"`
}

type issuerAndSerial struct {
	Issuer asn1.RawValue
	Serial *big.Int
}

type attribute struct {
	Type   asn1.ObjectIdentifier
	Values asn1.RawValue
}

func errInvalidDER() error {
	return errutil.BadRequest("Failed to parse SCEP message: invalid DER encoding")
}

// Parse verifies the signature on a pkiMessage and, for PKCSReq and RenewalReq, decrypts the CSR with the RA key.
func Parse(der []byte, raKey *rsa.PrivateKey) (*Request, error) {
	var ci contentInfo
	if _, err := asn1.Unmarshal(der, &ci); err != nil {
		return nil, errInvalidDER()
	}
	if !ci.ContentType.Equal(oidSignedData) {
		return nil, errutil.BadRequest("Unexpected content type: %s, expected SignedData", ci.ContentType)
	}
	var sd signedData
	if _, err := asn1.Unmarshal(ci.Content.Bytes, &sd); err != nil {
		return nil, errInvalidDER()
	}
	certs := parseCertificates(sd.Certificates.Bytes)
	if len(certs) == 0 {
		return nil, errutil.BadRequest("No certificates found in SCEP SignedData")
	}
	infos, err := children(sd.SignerInfos.Bytes)
	if err != nil {
		return nil, errInvalidDER()
	}
	if len(infos) == 0 {
		return nil, errutil.BadRequest("No signerInfos found in SCEP SignedData")
	}
	var si signerInfo
	if _, err := asn1.Unmarshal(infos[0].FullBytes, &si); err != nil {
		return nil, errInvalidDER()
	}
	if len(si.SignedAttrs.FullBytes) == 0 {
		return nil, errutil.BadRequest("No signed attributes found")
	}
	signer := findSigner(certs, si.SID)
	if signer == nil {
		return nil, errutil.BadRequest("Signer certificate not found matching SignerInfo issuer/serial")
	}
	hash, ok := hashForDigestOID(si.DigestAlgorithm.Algorithm)
	if !ok {
		return nil, errutil.BadRequest("Unsupported digest algorithm OID: %s", si.DigestAlgorithm.Algorithm)
	}
	attrs, err := parseAttributes(si.SignedAttrs.Bytes)
	if err != nil {
		return nil, errInvalidDER()
	}
	content := octetContent(sd.EncapContentInfo.EContent)
	if err := verifySignedAttributes(si, attrs, hash, content, signer); err != nil {
		return nil, err
	}

	req := &Request{SignerCertificate: signer}
	messageType, _ := attrs.printable(oidAttrMessageType)
	if messageType == "" {
		return nil, errutil.BadRequest("Missing SCEP messageType attribute")
	}
	req.Type = MessageType(messageType)
	if req.TransactionID, _ = attrs.printable(oidAttrTransactionID); req.TransactionID == "" {
		return nil, errutil.BadRequest("Missing SCEP transactionId attribute")
	}
	if req.SenderNonce = attrs.octets(oidAttrSenderNonce); len(req.SenderNonce) == 0 {
		return nil, errutil.BadRequest("Missing SCEP senderNonce attribute")
	}

	if req.Type == MessagePKCSReq || req.Type == MessageRenewalReq {
		if len(content) == 0 {
			return nil, errutil.BadRequest("No encapsulated content in SCEP SignedData for PKCSReq/RenewalReq")
		}
		if req.CSR, req.ClientCipherOID, err = openEnvelope(content, raKey); err != nil {
			return nil, err
		}
	}
	return req, nil
}

func verifySignedAttributes(si signerInfo, attrs attributes, hash crypto.Hash, content []byte, signer *x509.Certificate) error {
	messageDigest := attrs.octets(oidAttrMessageDigest)
	if messageDigest == nil {
		return errutil.BadRequest("Missing required messageDigest attribute in signed attributes")
	}
	h := hash.New()
	h.Write(content)
	if subtle.ConstantTimeCompare(h.Sum(nil), messageDigest) != 1 {
		return errutil.BadRequest("SCEP message integrity check failed: messageDigest mismatch")
	}
	if len(si.Signature) == 0 {
		return errutil.BadRequest("Missing signature in SCEP SignerInfo")
	}
	// The signature covers the attributes re-tagged as a universal SET (RFC 5652 section 5.4).
	signed := bytes.Clone(si.SignedAttrs.FullBytes)
	signed[0] = 0x31
	h = hash.New()
	h.Write(signed)
	pub, ok := signer.PublicKey.(*rsa.PublicKey)
	if !ok || rsa.VerifyPKCS1v15(pub, hash, h.Sum(nil), si.Signature) != nil {
		return errutil.BadRequest("SCEP message signature verification failed")
	}
	return nil
}

func parseCertificates(raw []byte) []*x509.Certificate {
	items, err := children(raw)
	if err != nil {
		return nil
	}
	var certs []*x509.Certificate
	for _, item := range items {
		if cert, err := x509.ParseCertificate(item.FullBytes); err == nil {
			certs = append(certs, cert)
		}
	}
	return certs
}

func findSigner(certs []*x509.Certificate, sid asn1.RawValue) *x509.Certificate {
	if sid.Class == asn1.ClassContextSpecific && sid.Tag == 0 {
		for _, cert := range certs {
			if len(cert.SubjectKeyId) > 0 && bytes.Equal(cert.SubjectKeyId, sid.Bytes) {
				return cert
			}
		}
		return nil
	}
	var ias issuerAndSerial
	if _, err := asn1.Unmarshal(sid.FullBytes, &ias); err != nil || ias.Serial == nil {
		return nil
	}
	for _, cert := range certs {
		if bytes.Equal(cert.RawIssuer, ias.Issuer.FullBytes) && cert.SerialNumber.Cmp(ias.Serial) == 0 {
			return cert
		}
	}
	return nil
}

type attributes []attribute

func parseAttributes(raw []byte) (attributes, error) {
	items, err := children(raw)
	if err != nil {
		return nil, err
	}
	attrs := make(attributes, 0, len(items))
	for _, item := range items {
		var a attribute
		if _, err := asn1.Unmarshal(item.FullBytes, &a); err != nil {
			return nil, err
		}
		attrs = append(attrs, a)
	}
	return attrs, nil
}

func (a attributes) first(oid asn1.ObjectIdentifier) *asn1.RawValue {
	for _, attr := range a {
		if !attr.Type.Equal(oid) {
			continue
		}
		values, err := children(attr.Values.Bytes)
		if err != nil || len(values) == 0 {
			return nil
		}
		return &values[0]
	}
	return nil
}

func (a attributes) printable(oid asn1.ObjectIdentifier) (string, bool) {
	value := a.first(oid)
	if value == nil {
		return "", false
	}
	return string(value.Bytes), true
}

func (a attributes) octets(oid asn1.ObjectIdentifier) []byte {
	value := a.first(oid)
	if value == nil || value.Tag != asn1.TagOctetString {
		return nil
	}
	return octetContent(*value)
}

func children(raw []byte) ([]asn1.RawValue, error) {
	var out []asn1.RawValue
	for len(raw) > 0 {
		var v asn1.RawValue
		rest, err := asn1.Unmarshal(raw, &v)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
		raw = rest
	}
	return out, nil
}

// octetContent returns the bytes of an OCTET STRING, joining the segments of a constructed one.
func octetContent(v asn1.RawValue) []byte {
	if !v.IsCompound {
		return v.Bytes
	}
	parts, err := children(v.Bytes)
	if err != nil {
		return nil
	}
	var out []byte
	for _, p := range parts {
		out = append(out, octetContent(p)...)
	}
	return out
}

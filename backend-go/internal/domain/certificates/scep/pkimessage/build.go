package pkimessage

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"math/big"
	"slices"
)

// FailInfo is the SCEP failInfo attribute of a failed CertRep.
type FailInfo string

const (
	FailBadAlg          FailInfo = "0"
	FailBadMessageCheck FailInfo = "1"
	FailBadRequest      FailInfo = "2"
	FailBadTime         FailInfo = "3"
	FailBadCertID       FailInfo = "4"
)

type pkiStatus string

const (
	statusSuccess pkiStatus = "0"
	statusFailure pkiStatus = "2"
	statusPending pkiStatus = "3"
)

// Recipient is the client a CertRep answers: the transaction it continues, the nonce it sent, the certificate
// its reply is encrypted to and the content cipher it used.
type Recipient struct {
	TransactionID  string
	RecipientNonce []byte
	Certificate    *x509.Certificate
	CipherOID      string
}

// RA signs CertReps with the SCEP registration authority certificate.
type RA struct {
	Certificate *x509.Certificate
	Key         *rsa.PrivateKey
}

// Success wraps the issued certificate in a certs-only SignedData, encrypts it to the client and signs the reply.
func Success(ra RA, to Recipient, issuedCertDER []byte) ([]byte, error) {
	if to.Certificate == nil {
		return nil, errors.New("pkimessage: success reply needs the recipient certificate")
	}
	payload, err := certsOnly(issuedCertDER)
	if err != nil {
		return nil, err
	}
	enveloped, err := envelope(payload, to)
	if err != nil {
		return nil, err
	}
	return signCertRep(ra, enveloped, to, statusSuccess, "")
}

// Pending tells the client to poll with GetCertInitial.
func Pending(ra RA, to Recipient) ([]byte, error) {
	return signCertRep(ra, nil, to, statusPending, "")
}

// Failure rejects the request with the given failInfo.
func Failure(ra RA, to Recipient, info FailInfo) ([]byte, error) {
	return signCertRep(ra, nil, to, statusFailure, info)
}

type outSignedData struct {
	Version          int
	DigestAlgorithms []pkix.AlgorithmIdentifier `asn1:"set"`
	EncapContentInfo encapContentInfo
	Certificates     asn1.RawValue   `asn1:"optional,tag:0"`
	SignerInfos      []outSignerInfo `asn1:"set"`
}

type outSignerInfo struct {
	Version            int
	SID                issuerAndSerial
	DigestAlgorithm    pkix.AlgorithmIdentifier
	SignedAttrs        asn1.RawValue
	SignatureAlgorithm pkix.AlgorithmIdentifier
	Signature          []byte
}

func certsOnly(certDER []byte) ([]byte, error) {
	signed, err := asn1.Marshal(outSignedData{
		Version:          1,
		DigestAlgorithms: []pkix.AlgorithmIdentifier{},
		EncapContentInfo: encapContentInfo{EContentType: oidData},
		Certificates:     asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: certDER},
		SignerInfos:      []outSignerInfo{},
	})
	if err != nil {
		return nil, err
	}
	return wrapContentInfo(oidSignedData, signed)
}

type outContentInfo struct {
	ContentType asn1.ObjectIdentifier
	Content     asn1.RawValue
}

func wrapContentInfo(contentType asn1.ObjectIdentifier, content []byte) ([]byte, error) {
	return asn1.Marshal(outContentInfo{
		ContentType: contentType,
		Content:     asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: content},
	})
}

type outKTRI struct {
	Version      int
	RID          issuerAndSerial
	KeyAlgorithm pkix.AlgorithmIdentifier
	EncryptedKey []byte
}

type outEncryptedContentInfo struct {
	ContentType      asn1.ObjectIdentifier
	ContentAlgorithm pkix.AlgorithmIdentifier
	EncryptedContent asn1.RawValue
}

type outEnvelopedData struct {
	Version        int
	RecipientInfos []outKTRI `asn1:"set"`
	EncContentInfo outEncryptedContentInfo
}

func envelope(payload []byte, to Recipient) ([]byte, error) {
	pub, ok := to.Certificate.PublicKey.(*rsa.PublicKey)
	if !ok {
		return nil, errors.New("pkimessage: recipient certificate does not hold an RSA key")
	}
	cipherOID := to.CipherOID
	spec, ok := supportedCipherOIDs[cipherOID]
	if !ok {
		cipherOID = defaultReplyCipher
		spec = supportedCipherOIDs[cipherOID]
	}
	key, iv, ciphertext, err := spec.encrypt(payload)
	if err != nil {
		return nil, err
	}
	encryptedKey, err := rsa.EncryptPKCS1v15(rand.Reader, pub, key)
	if err != nil {
		return nil, err
	}
	oid, err := parseOID(cipherOID)
	if err != nil {
		return nil, err
	}
	ivDER, err := asn1.Marshal(iv)
	if err != nil {
		return nil, err
	}
	enveloped, err := asn1.Marshal(outEnvelopedData{
		Version: 0,
		RecipientInfos: []outKTRI{{
			Version:      0,
			RID:          issuerAndSerial{Issuer: asn1.RawValue{FullBytes: to.Certificate.RawIssuer}, Serial: to.Certificate.SerialNumber},
			KeyAlgorithm: pkix.AlgorithmIdentifier{Algorithm: oidRSAEncryption},
			EncryptedKey: encryptedKey,
		}},
		EncContentInfo: outEncryptedContentInfo{
			ContentType:      oidData,
			ContentAlgorithm: pkix.AlgorithmIdentifier{Algorithm: oid, Parameters: asn1.RawValue{FullBytes: ivDER}},
			EncryptedContent: asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, Bytes: ciphertext},
		},
	})
	if err != nil {
		return nil, err
	}
	return wrapContentInfo(oidEnvelopedData, enveloped)
}

func parseOID(s string) (asn1.ObjectIdentifier, error) {
	for _, known := range []asn1.ObjectIdentifier{oidAES128CBC, oidAES256CBC, oidDESEDE3CBC} {
		if known.String() == s {
			return known, nil
		}
	}
	return nil, errors.New("pkimessage: unknown cipher " + s)
}

type outAttribute struct {
	Type   asn1.ObjectIdentifier
	Values []asn1.RawValue `asn1:"set"`
}

func marshalAttr(oid asn1.ObjectIdentifier, value any, params string) ([]byte, error) {
	v, err := asn1.MarshalWithParams(value, params)
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(outAttribute{Type: oid, Values: []asn1.RawValue{{FullBytes: v}}})
}

type signedAttr struct {
	oid    asn1.ObjectIdentifier
	value  any
	params string
}

func signCertRep(ra RA, inner []byte, to Recipient, status pkiStatus, info FailInfo) ([]byte, error) {
	senderNonce := make([]byte, 16)
	if _, err := rand.Read(senderNonce); err != nil {
		return nil, err
	}
	attrs := []signedAttr{
		{oidAttrMessageType, string(MessageCertRep), "printable"},
		{oidAttrTransactionID, to.TransactionID, "printable"},
		{oidAttrPKIStatus, string(status), "printable"},
		{oidAttrRecipientNonce, to.RecipientNonce, ""},
		{oidAttrSenderNonce, senderNonce, ""},
	}
	if status == statusFailure && info != "" {
		attrs = append(attrs, signedAttr{oidAttrFailInfo, string(info), "printable"})
	}
	return signMessage(ra, inner, attrs)
}

// signMessage builds the outer SignedData of a pkiMessage, with the signed attributes in DER SET OF order.
func signMessage(ra RA, inner []byte, scepAttrs []signedAttr) ([]byte, error) {
	digest := sha256.Sum256(inner)
	wanted := append([]signedAttr{
		{oidAttrContentType, oidData, ""},
		{oidAttrMessageDigest, digest[:], ""},
	}, scepAttrs...)
	encoded := make([][]byte, 0, len(wanted))
	for _, a := range wanted {
		der, err := marshalAttr(a.oid, a.value, a.params)
		if err != nil {
			return nil, err
		}
		encoded = append(encoded, der)
	}
	slices.SortFunc(encoded, bytes.Compare)
	attrBytes := bytes.Join(encoded, nil)

	set, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagSet, IsCompound: true, Bytes: attrBytes})
	if err != nil {
		return nil, err
	}
	hashed := sha256.Sum256(set)
	signature, err := rsa.SignPKCS1v15(rand.Reader, ra.Key, crypto.SHA256, hashed[:])
	if err != nil {
		return nil, err
	}

	encap := encapContentInfo{EContentType: oidData}
	if inner != nil {
		octets, err := asn1.Marshal(inner)
		if err != nil {
			return nil, err
		}
		encap.EContent = asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: octets}
	}
	signed, err := asn1.Marshal(outSignedData{
		Version:          1,
		DigestAlgorithms: []pkix.AlgorithmIdentifier{{Algorithm: oidSHA256}},
		EncapContentInfo: encap,
		Certificates:     asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: ra.Certificate.Raw},
		SignerInfos: []outSignerInfo{{
			Version:            1,
			SID:                issuerAndSerial{Issuer: asn1.RawValue{FullBytes: ra.Certificate.RawIssuer}, Serial: new(big.Int).Set(ra.Certificate.SerialNumber)},
			DigestAlgorithm:    pkix.AlgorithmIdentifier{Algorithm: oidSHA256},
			SignedAttrs:        asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: attrBytes},
			SignatureAlgorithm: pkix.AlgorithmIdentifier{Algorithm: oidSHA256WithRSA},
			Signature:          signature,
		}},
	})
	if err != nil {
		return nil, err
	}
	return wrapContentInfo(oidSignedData, signed)
}

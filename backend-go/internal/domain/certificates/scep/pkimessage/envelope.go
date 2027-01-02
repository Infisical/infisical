package pkimessage

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509/pkix"
	"encoding/asn1"

	"github.com/infisical/api/internal/platform/errutil"
)

type oaepParams struct {
	Hash    pkix.AlgorithmIdentifier `asn1:"explicit,optional,tag:0"`
	MGF     pkix.AlgorithmIdentifier `asn1:"explicit,optional,tag:1"`
	PSource pkix.AlgorithmIdentifier `asn1:"explicit,optional,tag:2"`
}

type keyTransport struct {
	oaep  bool
	hash  crypto.Hash
	label []byte
	oid   string
}

// openEnvelope decrypts the PKCS#10 request inside a pkcsPKIEnvelope and reports the client's content cipher.
func openEnvelope(content []byte, raKey *rsa.PrivateKey) ([]byte, string, error) {
	body := content
	var wrapped contentInfo
	if _, err := asn1.Unmarshal(content, &wrapped); err == nil && wrapped.ContentType.Equal(oidEnvelopedData) {
		body = wrapped.Content.Bytes
	}
	var env asn1.RawValue
	if _, err := asn1.Unmarshal(body, &env); err != nil {
		return nil, "", errutil.BadRequest("Failed to parse EnvelopedData DER")
	}
	elements, err := children(env.Bytes)
	if err != nil {
		return nil, "", errutil.BadRequest("Failed to parse EnvelopedData DER")
	}
	if len(elements) < 3 {
		return nil, "", errutil.BadRequest("EnvelopedData has unexpected structure: expected >= 3 elements, got %d", len(elements))
	}
	recipients, err := children(elements[1].Bytes)
	if err != nil || len(recipients) == 0 {
		return nil, "", errutil.BadRequest("No RecipientInfo found in EnvelopedData")
	}
	ktri, err := children(recipients[0].Bytes)
	if err != nil || len(ktri) < 4 {
		return nil, "", errutil.BadRequest("The SCEP request's recipient info is malformed, so its request could not be decrypted.")
	}
	transport, err := parseKeyTransport(ktri[2])
	if err != nil {
		return nil, "", err
	}
	if ktri[3].Class != asn1.ClassUniversal || ktri[3].Tag != asn1.TagOctetString {
		return nil, "", errutil.BadRequest("Failed to extract encrypted key from KeyTransRecipientInfo")
	}
	encryptedKey := octetContent(ktri[3])

	encContentInfo, err := children(elements[2].Bytes)
	if err != nil || len(encContentInfo) < 3 {
		return nil, "", errutil.BadRequest("EncryptedContentInfo has unexpected structure: expected >= 3 elements, got %d", len(encContentInfo))
	}
	var contentAlg pkix.AlgorithmIdentifier
	if _, err := asn1.Unmarshal(encContentInfo[1].FullBytes, &contentAlg); err != nil {
		return nil, "", errutil.BadRequest("Failed to extract IV from content encryption algorithm")
	}
	cipherOID := contentAlg.Algorithm.String()
	spec, ok := supportedCipherOIDs[cipherOID]
	if !ok {
		return nil, "", errutil.BadRequest("Unsupported cipher OID: %s", cipherOID)
	}
	var iv []byte
	if _, err := asn1.Unmarshal(contentAlg.Parameters.FullBytes, &iv); err != nil || len(iv) == 0 {
		return nil, "", errutil.BadRequest("Failed to extract IV from content encryption algorithm")
	}
	encrypted := octetContent(encContentInfo[2])
	if len(encrypted) == 0 {
		return nil, "", errutil.BadRequest("Failed to extract encrypted content from EncryptedContentInfo")
	}

	decryptFailed := func() error {
		oid := transport.oid
		if oid == "" {
			oid = "unreadable"
		}
		return errutil.BadRequest("Failed to decrypt SCEP enveloped data (key encryption algorithm %s)", oid)
	}
	key := make([]byte, spec.keySize)
	if transport.oaep {
		key, err = rsa.DecryptOAEP(transport.hash.New(), nil, raKey, encryptedKey, transport.label)
		if err != nil {
			return nil, "", decryptFailed()
		}
	} else {
		// A wrong PKCS#1 v1.5 key must fail the same way as a wrong pad (Bleichenbacher), so a random key
		// stands in for it and the symmetric decryption is what fails.
		if _, err := rand.Read(key); err != nil {
			return nil, "", err
		}
		if err := rsa.DecryptPKCS1v15SessionKey(nil, raKey, encryptedKey, key); err != nil {
			return nil, "", decryptFailed()
		}
	}
	plain, err := spec.decrypt(key, iv, encrypted)
	if err != nil {
		return nil, "", decryptFailed()
	}
	return plain, cipherOID, nil
}

func parseKeyTransport(raw asn1.RawValue) (keyTransport, error) {
	var alg pkix.AlgorithmIdentifier
	if _, err := asn1.Unmarshal(raw.FullBytes, &alg); err != nil {
		return keyTransport{}, nil
	}
	oid := alg.Algorithm.String()
	if !alg.Algorithm.Equal(oidRSAESOAEP) {
		return keyTransport{oid: oid}, nil
	}

	params := oaepParams{Hash: pkix.AlgorithmIdentifier{Algorithm: oidSHA1}}
	mgfHash := oidSHA1
	if alg.Parameters.Tag == asn1.TagSequence && alg.Parameters.IsCompound {
		if _, err := asn1.Unmarshal(alg.Parameters.FullBytes, &params); err != nil {
			return keyTransport{}, errutil.BadRequest("The SCEP client sent malformed RSA-OAEP parameters, so its request could not be decrypted.")
		}
		if len(params.Hash.Algorithm) == 0 {
			params.Hash.Algorithm = oidSHA1
		}
		if len(params.MGF.Algorithm) > 0 {
			mgfHash = nil
			var inner pkix.AlgorithmIdentifier
			if params.MGF.Algorithm.Equal(oidMGF1) && params.MGF.Parameters.Tag == asn1.TagSequence {
				if _, err := asn1.Unmarshal(params.MGF.Parameters.FullBytes, &inner); err == nil {
					mgfHash = inner.Algorithm
				}
			}
		}
	}
	hash, ok := hashForDigestOID(params.Hash.Algorithm)
	if !ok || !mgfHash.Equal(params.Hash.Algorithm) {
		reported := params.MGF.Algorithm.String()
		if mgfHash != nil {
			reported = mgfHash.String()
		}
		return keyTransport{}, errutil.BadRequest("The SCEP client used RSA-OAEP with unsupported parameters (hash OID %s, mask generation OID %s). RSA-OAEP is supported with SHA-1, SHA-256, SHA-384, or SHA-512 and MGF1 using the same hash.", params.Hash.Algorithm, reported)
	}

	transport := keyTransport{oaep: true, hash: hash, oid: oid}
	if len(params.PSource.Algorithm) > 0 {
		if !params.PSource.Algorithm.Equal(oidPSpecified) {
			return keyTransport{}, errutil.BadRequest("The SCEP client used an unsupported RSA-OAEP label source (OID %s). Only an explicit label (pSpecified) is supported.", params.PSource.Algorithm)
		}
		var label []byte
		if _, err := asn1.Unmarshal(params.PSource.Parameters.FullBytes, &label); err == nil && len(label) > 0 {
			transport.label = label
		}
	}
	return transport, nil
}

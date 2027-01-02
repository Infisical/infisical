package pkimessage

import (
	"crypto/x509"
	"encoding/asn1"
	"errors"
)

// BuildRequest builds the pkiMessage a SCEP client sends: the CSR (nil for GetCertInitial) encrypted to the RA
// certificate with cipherOID and signed with the client's key.
func BuildRequest(client RA, raCert *x509.Certificate, messageType MessageType, transactionID string, senderNonce, csr []byte, cipherOID string) ([]byte, error) {
	var inner []byte
	if csr != nil {
		var err error
		if inner, err = envelope(csr, Recipient{Certificate: raCert, CipherOID: cipherOID}); err != nil {
			return nil, err
		}
	}
	return signMessage(client, inner, []signedAttr{
		{oidAttrMessageType, string(messageType), "printable"},
		{oidAttrTransactionID, transactionID, "printable"},
		{oidAttrSenderNonce, senderNonce, ""},
	})
}

// ReadCertRep returns the pkiStatus ("0" success, "2" failure, "3" pending) and failInfo of a CertRep.
func ReadCertRep(der []byte) (status string, info FailInfo, err error) {
	if _, err := Parse(der, nil); err != nil {
		return "", "", err
	}
	var ci contentInfo
	var sd signedData
	var si signerInfo
	if _, err := asn1.Unmarshal(der, &ci); err != nil {
		return "", "", err
	}
	if _, err := asn1.Unmarshal(ci.Content.Bytes, &sd); err != nil {
		return "", "", err
	}
	infos, err := children(sd.SignerInfos.Bytes)
	if err != nil || len(infos) == 0 {
		return "", "", errors.New("pkimessage: CertRep has no signer")
	}
	if _, err := asn1.Unmarshal(infos[0].FullBytes, &si); err != nil {
		return "", "", err
	}
	attrs, err := parseAttributes(si.SignedAttrs.Bytes)
	if err != nil {
		return "", "", err
	}
	status, _ = attrs.printable(oidAttrPKIStatus)
	failInfo, _ := attrs.printable(oidAttrFailInfo)
	return status, FailInfo(failInfo), nil
}

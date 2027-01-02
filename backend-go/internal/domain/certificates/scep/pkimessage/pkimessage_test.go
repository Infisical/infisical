package pkimessage

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"math/big"
	"strings"
	"testing"
	"time"
)

type party struct {
	cert *x509.Certificate
	key  *rsa.PrivateKey
}

func (p party) ra() RA { return RA{Certificate: p.cert, Key: p.key} }

func newParty(t *testing.T, cn string) party {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: cn},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return party{cert: cert, key: key}
}

func clientRequest(t *testing.T, client, ra party, messageType MessageType, payload []byte, cipherOID string) []byte {
	t.Helper()
	var inner []byte
	if payload != nil {
		var err error
		inner, err = envelope(payload, Recipient{Certificate: ra.cert, CipherOID: cipherOID})
		if err != nil {
			t.Fatal(err)
		}
	}
	der, err := signMessage(client.ra(), inner, []signedAttr{
		{oidAttrMessageType, string(messageType), "printable"},
		{oidAttrTransactionID, "txn-1", "printable"},
		{oidAttrSenderNonce, []byte("0123456789abcdef"), ""},
	})
	if err != nil {
		t.Fatal(err)
	}
	return der
}

func TestParsePKCSReqDecryptsCSR(t *testing.T) {
	ra, client := newParty(t, "ra"), newParty(t, "client")
	csr := []byte("pkcs10 request bytes")
	for _, cipherOID := range []string{oidAES128CBC.String(), oidAES256CBC.String(), oidDESEDE3CBC.String()} {
		req, err := Parse(clientRequest(t, client, ra, MessagePKCSReq, csr, cipherOID), ra.key)
		if err != nil {
			t.Fatalf("%s: %v", cipherOID, err)
		}
		if req.Type != MessagePKCSReq || req.TransactionID != "txn-1" || string(req.SenderNonce) != "0123456789abcdef" {
			t.Fatalf("unexpected attributes: %+v", req)
		}
		if !bytes.Equal(req.CSR, csr) || req.ClientCipherOID != cipherOID || !req.SignerCertificate.Equal(client.cert) {
			t.Fatalf("unexpected content: %+v", req)
		}
	}
}

func TestParseGetCertInitialSkipsEnvelope(t *testing.T) {
	ra, client := newParty(t, "ra"), newParty(t, "client")
	req, err := Parse(clientRequest(t, client, ra, MessageGetCertInitial, nil, ""), ra.key)
	if err != nil {
		t.Fatal(err)
	}
	if req.Type != MessageGetCertInitial || req.CSR != nil {
		t.Fatalf("unexpected request: %+v", req)
	}
}

func TestParseRejections(t *testing.T) {
	ra, client, other := newParty(t, "ra"), newParty(t, "client"), newParty(t, "other")
	valid := clientRequest(t, client, ra, MessagePKCSReq, []byte("csr"), oidAES256CBC.String())

	tampered := bytes.Clone(valid)
	tampered[len(tampered)-1] ^= 0xff

	noContent := clientRequest(t, client, ra, MessagePKCSReq, nil, "")

	dataInfo, _ := wrapContentInfo(oidData, []byte{0x04, 0x00})

	cases := []struct {
		name string
		der  []byte
		key  *rsa.PrivateKey
		want string
	}{
		{"garbage", []byte("not der"), ra.key, "Failed to parse SCEP message: invalid DER encoding"},
		{"not signed data", dataInfo, ra.key, "Unexpected content type: 1.2.840.113549.1.7.1, expected SignedData"},
		{"bad signature", tampered, ra.key, "SCEP message signature verification failed"},
		{"missing content", noContent, ra.key, "No encapsulated content in SCEP SignedData for PKCSReq/RenewalReq"},
		{"wrong RA key", valid, other.key, "Failed to decrypt SCEP enveloped data (key encryption algorithm 1.2.840.113549.1.1.1)"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Parse(tc.der, tc.key)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want %q", err, tc.want)
			}
		})
	}
}

func TestCertRepReplies(t *testing.T) {
	ra, client := newParty(t, "ra"), newParty(t, "client")
	req, err := Parse(clientRequest(t, client, ra, MessagePKCSReq, []byte("csr"), oidAES128CBC.String()), ra.key)
	if err != nil {
		t.Fatal(err)
	}

	t.Run("success is encrypted to the client", func(t *testing.T) {
		issued := newParty(t, "issued")
		der, err := Success(ra.ra(), req.ReplyTo(), issued.cert.Raw)
		if err != nil {
			t.Fatal(err)
		}
		attrs, content := readCertRep(t, der, ra)
		if s, _ := attrs.printable(oidAttrPKIStatus); s != string(statusSuccess) {
			t.Fatalf("status %q", s)
		}
		payload, cipherOID, err := openEnvelope(content, client.key)
		if err != nil {
			t.Fatal(err)
		}
		if cipherOID != oidAES128CBC.String() {
			t.Fatalf("reply cipher %s", cipherOID)
		}
		var ci contentInfo
		if _, err := asn1.Unmarshal(payload, &ci); err != nil {
			t.Fatal(err)
		}
		var sd signedData
		if _, err := asn1.Unmarshal(ci.Content.Bytes, &sd); err != nil {
			t.Fatal(err)
		}
		certs := parseCertificates(sd.Certificates.Bytes)
		if len(certs) != 1 || !certs[0].Equal(issued.cert) {
			t.Fatalf("certs-only payload holds %d certs", len(certs))
		}
	})

	t.Run("failure carries failInfo", func(t *testing.T) {
		der, err := Failure(ra.ra(), req.ReplyTo(), FailBadRequest)
		if err != nil {
			t.Fatal(err)
		}
		attrs, content := readCertRep(t, der, ra)
		status, _ := attrs.printable(oidAttrPKIStatus)
		info, _ := attrs.printable(oidAttrFailInfo)
		if status != string(statusFailure) || info != string(FailBadRequest) || len(content) != 0 {
			t.Fatalf("status %q failInfo %q", status, info)
		}
		if nonce := attrs.octets(oidAttrRecipientNonce); string(nonce) != "0123456789abcdef" {
			t.Fatalf("recipientNonce %q", nonce)
		}
	})

	t.Run("pending has no failInfo", func(t *testing.T) {
		der, err := Pending(ra.ra(), req.ReplyTo())
		if err != nil {
			t.Fatal(err)
		}
		attrs, _ := readCertRep(t, der, ra)
		status, _ := attrs.printable(oidAttrPKIStatus)
		if _, hasInfo := attrs.printable(oidAttrFailInfo); status != string(statusPending) || hasInfo {
			t.Fatalf("status %q", status)
		}
	})
}

// readCertRep checks the reply parses as a pkiMessage signed by the RA and returns its attributes and content.
func readCertRep(t *testing.T, der []byte, ra party) (attributes, []byte) {
	t.Helper()
	parsed, err := Parse(der, nil)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Type != MessageCertRep || parsed.TransactionID != "txn-1" || !parsed.SignerCertificate.Equal(ra.cert) {
		t.Fatalf("unexpected reply %+v", parsed)
	}
	var ci contentInfo
	if _, err := asn1.Unmarshal(der, &ci); err != nil {
		t.Fatal(err)
	}
	var sd signedData
	if _, err := asn1.Unmarshal(ci.Content.Bytes, &sd); err != nil {
		t.Fatal(err)
	}
	infos, _ := children(sd.SignerInfos.Bytes)
	var si signerInfo
	if _, err := asn1.Unmarshal(infos[0].FullBytes, &si); err != nil {
		t.Fatal(err)
	}
	attrs, err := parseAttributes(si.SignedAttrs.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return attrs, octetContent(sd.EncapContentInfo.EContent)
}

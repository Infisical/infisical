package models

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1" //nolint:gosec // PKCS#12 MAC and key derivation are defined over SHA-1; importers expect it.
	"crypto/x509"
	"encoding/asn1"
	"encoding/pem"
	"fmt"
	"unicode/utf16"

	"github.com/infisical/api/internal/platform/errutil"
)

// The keystore layout matches what the TS backend writes (node-forge key encryption, pkijs bags): Windows
// Server and PowerShell import it, which a 64-byte salt or re-encoded certificates break.
const (
	pkcs12IterationCount = 2048
	pkcs12SaltBytes      = 8
)

var (
	oidData                = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 1}
	oidCertBag             = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 12, 10, 1, 3}
	oidShroudedKeyBag      = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 12, 10, 1, 2}
	oidX509Certificate     = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 22, 1}
	oidLocalKeyID          = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 21}
	oidFriendlyName        = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 20}
	oidPBES2               = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 5, 13}
	oidPBKDF2              = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 5, 12}
	oidAES256CBC           = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 42}
	oidSHA1                = asn1.ObjectIdentifier{1, 3, 14, 3, 2, 26}
	compositeSignatureArc  = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 6}
	pkcs12MacKeyDerivation = byte(3)
)

// PKCS12Input is what goes into a keystore: the certificate first, then its chain, each as the DER Infisical
// stored, and the certificate's private key in PEM.
type PKCS12Input struct {
	CertificatePEM string
	ChainPEM       string
	PrivateKeyPEM  string
	Password       string
	Alias          string
}

// EncodePKCS12 builds a password-protected PKCS#12 keystore. Only RSA keys are exported this way.
func EncodePKCS12(in PKCS12Input) ([]byte, error) {
	key, err := parseRSAPrivateKey(in.PrivateKeyPEM)
	if err != nil {
		return nil, err
	}
	leaf, err := ParseCertificate([]byte(in.CertificatePEM))
	if err != nil {
		return nil, failedPKCS12(err)
	}
	ders := [][]byte{leaf.Raw}
	for _, block := range SplitPEMChain(in.ChainPEM) {
		if c, err := x509.ParseCertificate(block); err == nil {
			ders = append(ders, c.Raw)
		}
	}

	localKeyID := sha1.Sum(ders[0]) //nolint:gosec // importers pair the key and certificate by SHA-1 thumbprint.
	pairing := [][]byte{attribute(oidLocalKeyID, octetString(localKeyID[:]))}
	if in.Alias != "" {
		pairing = append(pairing, attribute(oidFriendlyName, bmpString(in.Alias)))
	}

	certBags := make([][]byte, len(ders))
	for i, der := range ders {
		bag := sequence(objectID(oidX509Certificate), explicit0(octetString(der)))
		var attrs [][]byte
		if i == 0 {
			attrs = pairing
		}
		certBags[i] = safeBag(oidCertBag, bag, attrs)
	}

	shrouded, err := encryptPrivateKeyInfo(key, in.Password)
	if err != nil {
		return nil, failedPKCS12(err)
	}
	keyBag := safeBag(oidShroudedKeyBag, shrouded, pairing)

	authSafe := sequence(dataContentInfo(sequence(certBags...)), dataContentInfo(sequence(keyBag)))

	macSalt := make([]byte, pkcs12SaltBytes)
	if _, err := rand.Read(macSalt); err != nil {
		return nil, failedPKCS12(err)
	}
	macKey := pkcs12KDF(bmpPassword(in.Password), macSalt, pkcs12MacKeyDerivation, pkcs12IterationCount, sha1.Size)
	mac := hmac.New(sha1.New, macKey)
	mac.Write(authSafe)
	macData := sequence(
		sequence(sequence(objectID(oidSHA1)), octetString(mac.Sum(nil))),
		octetString(macSalt),
		integer(pkcs12IterationCount),
	)
	return sequence(integer(3), dataContentInfo(authSafe), macData), nil
}

func failedPKCS12(err error) error {
	return errutil.BadRequest("Failed to generate PKCS12 keystore: %s", err.Error())
}

func parseRSAPrivateKey(keyPEM string) (*rsa.PrivateKey, error) {
	unsupported := errutil.BadRequest("PKCS#12 export is not supported for this key type. Use PEM format instead.")
	block, _ := pem.Decode([]byte(keyPEM))
	if block == nil {
		return nil, unsupported
	}
	if key, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		if rsaKey, ok := key.(*rsa.PrivateKey); ok {
			return rsaKey, nil
		}
		return nil, unsupported
	}
	if rsaKey, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return rsaKey, nil
	}
	return nil, unsupported
}

// encryptPrivateKeyInfo is PBES2 with PBKDF2-HMAC-SHA1 and AES-256-CBC, as node-forge writes it: the PBKDF2
// parameters carry only the salt and iteration count.
func encryptPrivateKeyInfo(key *rsa.PrivateKey, password string) ([]byte, error) {
	plain, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, pkcs12SaltBytes)
	iv := make([]byte, aes.BlockSize)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	if _, err := rand.Read(iv); err != nil {
		return nil, err
	}
	dk, err := pbkdf2.Key(sha1.New, string(forgeBinaryPassword(password)), salt, pkcs12IterationCount, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(dk)
	if err != nil {
		return nil, err
	}
	padding := aes.BlockSize - len(plain)%aes.BlockSize
	padded := append(append([]byte{}, plain...), make([]byte, padding)...)
	for i := len(plain); i < len(padded); i++ {
		padded[i] = byte(padding)
	}
	encrypted := make([]byte, len(padded))
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(encrypted, padded)

	algorithm := sequence(objectID(oidPBES2), sequence(
		sequence(objectID(oidPBKDF2), sequence(octetString(salt), integer(pkcs12IterationCount))),
		sequence(objectID(oidAES256CBC), octetString(iv)),
	))
	return sequence(algorithm, octetString(encrypted)), nil
}

// forgeBinaryPassword is the password as node-forge feeds it to PBKDF2: one byte per UTF-16 code unit. It is
// the Latin-1 bytes for any password within Latin-1.
func forgeBinaryPassword(password string) []byte {
	units := utf16.Encode([]rune(password))
	out := make([]byte, len(units))
	for i, u := range units {
		out[i] = byte(u)
	}
	return out
}

// bmpPassword is the password as PKCS#12 key derivation takes it: UTF-16BE with a terminating zero.
func bmpPassword(password string) []byte {
	units := utf16.Encode([]rune(password))
	out := make([]byte, 0, 2*len(units)+2)
	for _, u := range units {
		out = append(out, byte(u>>8), byte(u))
	}
	return append(out, 0, 0)
}

// pkcs12KDF is the key derivation of RFC 7292 appendix B.2 over SHA-1.
func pkcs12KDF(password, salt []byte, id byte, iterations, size int) []byte {
	const v = 64
	fill := func(in []byte) []byte {
		if len(in) == 0 {
			return nil
		}
		n := v * ((len(in) + v - 1) / v)
		out := make([]byte, n)
		for i := range out {
			out[i] = in[i%len(in)]
		}
		return out
	}
	d := make([]byte, v)
	for i := range d {
		d[i] = id
	}
	input := append(fill(salt), fill(password)...)
	var out []byte
	for len(out) < size {
		h := sha1.New() //nolint:gosec // defined over SHA-1 by RFC 7292.
		h.Write(d)
		h.Write(input)
		a := h.Sum(nil)
		for i := 1; i < iterations; i++ {
			sum := sha1.Sum(a) //nolint:gosec // defined over SHA-1 by RFC 7292.
			a = sum[:]
		}
		out = append(out, a...)
		b := fill(a)
		for j := 0; j < len(input); j += v {
			carry := 1
			for k := v - 1; k >= 0; k-- {
				carry += int(input[j+k]) + int(b[k])
				input[j+k] = byte(carry)
				carry >>= 8
			}
		}
	}
	return out[:size]
}

// IsCompositeSigned reports whether the certificate or any certificate in the chain uses a composite
// (ML-DSA with a classical algorithm) key or signature, which Infisical exports as PEM only.
func IsCompositeSigned(pemTexts ...string) bool {
	for _, text := range pemTexts {
		for _, der := range SplitPEMChain(text) {
			var parsed struct {
				TBS struct {
					Version   asn1.RawValue `asn1:"optional,explicit,tag:0"`
					Serial    asn1.RawValue
					Signature struct{ Algorithm asn1.ObjectIdentifier }
					Issuer    asn1.RawValue
					Validity  asn1.RawValue
					Subject   asn1.RawValue
					PublicKey struct {
						Algorithm struct{ Algorithm asn1.ObjectIdentifier }
					}
				}
			}
			if _, err := asn1.UnmarshalWithParams(der, &parsed, ""); err != nil {
				continue
			}
			if underArc(parsed.TBS.Signature.Algorithm) || underArc(parsed.TBS.PublicKey.Algorithm.Algorithm) {
				return true
			}
		}
	}
	return false
}

func underArc(oid asn1.ObjectIdentifier) bool {
	return len(oid) == len(compositeSignatureArc)+1 && oid[:len(compositeSignatureArc)].Equal(compositeSignatureArc)
}

// SplitPEMChain returns the DER of every CERTIFICATE block in a PEM text.
func SplitPEMChain(text string) [][]byte {
	var out [][]byte
	rest := []byte(text)
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			return out
		}
		if block.Type == "CERTIFICATE" {
			out = append(out, block.Bytes)
		}
	}
}

func dataContentInfo(content []byte) []byte {
	return sequence(objectID(oidData), explicit0(octetString(content)))
}

func safeBag(bagID asn1.ObjectIdentifier, value []byte, attributes [][]byte) []byte {
	parts := [][]byte{objectID(bagID), explicit0(value)}
	if len(attributes) > 0 {
		parts = append(parts, tlv(0x31, attributes...))
	}
	return sequence(parts...)
}

func attribute(id asn1.ObjectIdentifier, value []byte) []byte {
	return sequence(objectID(id), tlv(0x31, value))
}

func bmpString(s string) []byte {
	units := utf16.Encode([]rune(s))
	b := make([]byte, 0, 2*len(units))
	for _, u := range units {
		b = append(b, byte(u>>8), byte(u))
	}
	return tlv(0x1e, b)
}

func sequence(parts ...[]byte) []byte { return tlv(0x30, parts...) }
func explicit0(inner []byte) []byte   { return tlv(0xa0, inner) }
func octetString(b []byte) []byte     { return tlv(0x04, b) }

func objectID(oid asn1.ObjectIdentifier) []byte {
	der, err := asn1.Marshal(oid)
	if err != nil {
		panic(fmt.Sprintf("pkcs12: constant OID %v does not encode: %v", oid, err))
	}
	return der
}

func integer(n int) []byte {
	der, err := asn1.Marshal(n)
	if err != nil {
		panic(fmt.Sprintf("pkcs12: integer %d does not encode: %v", n, err))
	}
	return der
}

func tlv(tag byte, parts ...[]byte) []byte {
	var body []byte
	for _, p := range parts {
		body = append(body, p...)
	}
	out := []byte{tag}
	switch n := len(body); {
	case n < 0x80:
		out = append(out, byte(n))
	case n < 0x100:
		out = append(out, 0x81, byte(n))
	case n < 0x10000:
		out = append(out, 0x82, byte(n>>8), byte(n))
	default:
		out = append(out, 0x83, byte(n>>16), byte(n>>8), byte(n))
	}
	return append(out, body...)
}

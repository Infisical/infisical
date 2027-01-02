package models

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/mlkem"
	"crypto/sha256"
	"encoding/asn1"
	"errors"
)

// ML-KEM keys are stored as RFC 9935 PKCS#8 DER, the format OpenSSL writes for the TS backend. The Go standard
// library has ML-KEM-768 and ML-KEM-1024 and builds a decapsulation key from its 64-byte seed only, so:
//   - ML-KEM-512 fails with 501 NotImplemented;
//   - a private key that carries only the expanded form (no seed) fails with 501 NotImplemented;
//   - keys generated here use the seed-only form, which OpenSSL reads.

const (
	kemSeedBytes         = 64
	kemSharedSecretBytes = 32

	kemWrapVersion      = 0x01
	kemWrapHeaderBytes  = 2
	kemWrapIVBytes      = 12
	kemWrapAuthTagBytes = 16
	kemWrapKEKBytes     = 32
	kemWrapInfoPrefix   = "infisical-kms-ml-kem-wrap-v1:"

	// MaxKemWrapPlaintextBytes is the largest plaintext WrapKey accepts.
	MaxKemWrapPlaintextBytes = 64 * 1024

	kemInvalidPrivateKeyMessage = "Invalid private key material. Provide an ML-KEM private key in RFC 9935 PKCS#8 DER format (seed, expandedKey, or both)."
)

// ErrWrappedKeyInvalid is returned by UnwrapKey when the wrapped key was not produced for this key or was
// altered. Callers word their own refusal for it.
var ErrWrappedKeyInvalid = errors.New("The KMS key could not unwrap the wrapped key") //nolint:staticcheck // message matches the TS error

type kemConfig struct {
	displayName      string
	oid              asn1.ObjectIdentifier
	algID            byte
	ciphertextBytes  int
	publicKeyBytes   int
	expandedKeyBytes int
}

var kemConfigs = map[string]kemConfig{
	AlgorithmMLKEM512:  {"ML-KEM-512", asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 4, 1}, 1, 768, 800, 1632},
	AlgorithmMLKEM768:  {"ML-KEM-768", asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 4, 2}, 2, 1088, 1184, 2400},
	AlgorithmMLKEM1024: {"ML-KEM-1024", asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 4, 3}, 3, 1568, 1568, 3168},
}

func kemAlgorithmByOID(oid asn1.ObjectIdentifier) (string, bool) {
	for algorithm, config := range kemConfigs {
		if config.oid.Equal(oid) {
			return algorithm, true
		}
	}
	return "", false
}

// derTLV is one DER element with a single-byte tag.
type derTLV struct {
	tag   byte
	value []byte
	rest  []byte
}

// readDERTLV reads one element and refuses anything that is not minimal DER.
func readDERTLV(buf []byte) (derTLV, bool) {
	if len(buf) < 2 || buf[0]&0x1f == 0x1f {
		return derTLV{}, false
	}
	length, start := int(buf[1]), 2
	if buf[1] >= 0x80 {
		n := int(buf[1] & 0x7f)
		if n == 0 || n > 4 || len(buf) < 2+n || buf[2] == 0 {
			return derTLV{}, false
		}
		length = 0
		for _, b := range buf[2 : 2+n] {
			length = length<<8 | int(b)
		}
		if length < 0x80 {
			return derTLV{}, false
		}
		start = 2 + n
	}
	if length > len(buf)-start {
		return derTLV{}, false
	}
	return derTLV{tag: buf[0], value: buf[start : start+length], rest: buf[start+length:]}, true
}

const maxDERNestingDepth = 16

func isCanonicalDERTree(buf []byte, depth int) bool {
	if depth > maxDERNestingDepth {
		return false
	}
	for len(buf) > 0 {
		tlv, ok := readDERTLV(buf)
		if !ok {
			return false
		}
		if tlv.tag&0x20 != 0 && !isCanonicalDERTree(tlv.value, depth+1) {
			return false
		}
		buf = tlv.rest
	}
	return true
}

// kemPrivateKey is a parsed ML-KEM PKCS#8 private key.
type kemPrivateKey struct {
	algorithm         string
	seed              []byte // nil when the key carries only the expanded form
	expanded          []byte // nil when the key carries only the seed
	embeddedPublicKey []byte // nil when absent
}

func parseKemPKCS8(der []byte) (*kemPrivateKey, bool) {
	outer, ok := readDERTLV(der)
	if !ok || outer.tag != 0x30 || len(outer.rest) != 0 {
		return nil, false
	}
	version, ok := readDERTLV(outer.value)
	if !ok || version.tag != 0x02 || len(version.value) != 1 || version.value[0] > 1 {
		return nil, false
	}
	algorithmID, ok := readDERTLV(version.rest)
	if !ok || algorithmID.tag != 0x30 {
		return nil, false
	}
	var oid asn1.ObjectIdentifier
	if rest, err := asn1.Unmarshal(algorithmID.value, &oid); err != nil || len(rest) != 0 {
		return nil, false
	}
	algorithm, ok := kemAlgorithmByOID(oid)
	if !ok {
		return nil, false
	}
	privateKey, ok := readDERTLV(algorithmID.rest)
	if !ok || privateKey.tag != 0x04 {
		return nil, false
	}
	key := &kemPrivateKey{algorithm: algorithm}

	rest := privateKey.rest
	if len(rest) > 0 && rest[0] == 0xa0 {
		attributes, ok := readDERTLV(rest)
		if !ok || !isCanonicalDERTree(attributes.value, 0) {
			return nil, false
		}
		rest = attributes.rest
	}
	if len(rest) > 0 && rest[0] == 0x81 {
		publicKey, ok := readDERTLV(rest)
		if version.value[0] != 1 || !ok || len(publicKey.value) < 2 || publicKey.value[0] != 0 {
			return nil, false
		}
		key.embeddedPublicKey = publicKey.value[1:]
		rest = publicKey.rest
	}
	if len(rest) != 0 || (version.value[0] == 1 && key.embeddedPublicKey == nil) {
		return nil, false
	}

	expandedKeyBytes := kemConfigs[algorithm].expandedKeyBytes
	inner, ok := readDERTLV(privateKey.value)
	if !ok || len(inner.rest) != 0 {
		return nil, false
	}
	switch {
	case inner.tag == 0x80 && len(inner.value) == kemSeedBytes:
		key.seed = inner.value
	case inner.tag == 0x04 && len(inner.value) == expandedKeyBytes:
		key.expanded = inner.value
	case inner.tag == 0x30:
		seed, ok := readDERTLV(inner.value)
		if !ok || seed.tag != 0x04 || len(seed.value) != kemSeedBytes {
			return nil, false
		}
		expanded, ok := readDERTLV(seed.rest)
		if !ok || expanded.tag != 0x04 || len(expanded.value) != expandedKeyBytes || len(expanded.rest) != 0 {
			return nil, false
		}
		key.seed, key.expanded = seed.value, expanded.value
	default:
		return nil, false
	}
	return key, true
}

// kemDecapsulator is the part of mlkem.DecapsulationKey768 and DecapsulationKey1024 this package uses.
type kemDecapsulator interface {
	Decapsulate(ciphertext []byte) ([]byte, error)
	publicKeyBytes() []byte
	encapsulate() (sharedSecret, ciphertext []byte)
}

type kem768 struct{ key *mlkem.DecapsulationKey768 }

func (k kem768) Decapsulate(ct []byte) ([]byte, error) { return k.key.Decapsulate(ct) }
func (k kem768) publicKeyBytes() []byte                { return k.key.EncapsulationKey().Bytes() }
func (k kem768) encapsulate() ([]byte, []byte)         { return k.key.EncapsulationKey().Encapsulate() }

type kem1024 struct{ key *mlkem.DecapsulationKey1024 }

func (k kem1024) Decapsulate(ct []byte) ([]byte, error) { return k.key.Decapsulate(ct) }
func (k kem1024) publicKeyBytes() []byte                { return k.key.EncapsulationKey().Bytes() }
func (k kem1024) encapsulate() ([]byte, []byte)         { return k.key.EncapsulationKey().Encapsulate() }

func kemFromSeed(algorithm string, seed []byte) (kemDecapsulator, error) {
	switch algorithm {
	case AlgorithmMLKEM768:
		key, err := mlkem.NewDecapsulationKey768(seed)
		if err != nil {
			return nil, err
		}
		return kem768{key}, nil
	case AlgorithmMLKEM1024:
		key, err := mlkem.NewDecapsulationKey1024(seed)
		if err != nil {
			return nil, err
		}
		return kem1024{key}, nil
	}
	return nil, notImplemented(kemConfigs[algorithm].displayName)
}

// openKemPrivateKey parses stored or imported PKCS#8 bytes and checks them against the declared algorithm.
func openKemPrivateKey(der []byte, algorithm string) (kemDecapsulator, error) {
	config := kemConfigs[algorithm]
	parsed, ok := parseKemPKCS8(der)
	if !ok {
		return nil, ruleViolation(kemInvalidPrivateKeyMessage)
	}
	if parsed.algorithm != algorithm {
		return nil, ruleViolation("Key material does not match the declared algorithm. Expected %s but the key is %s.",
			config.displayName, kemConfigs[parsed.algorithm].displayName)
	}
	if parsed.embeddedPublicKey != nil && len(parsed.embeddedPublicKey) != config.publicKeyBytes {
		return nil, ruleViolation(kemInvalidPrivateKeyMessage)
	}
	if algorithm == AlgorithmMLKEM512 {
		return nil, notImplemented(config.displayName)
	}
	if parsed.seed == nil {
		return nil, notImplemented("ML-KEM private keys without a seed")
	}
	key, err := kemFromSeed(algorithm, parsed.seed)
	if err != nil {
		return nil, err
	}
	publicKey := key.publicKeyBytes()
	if parsed.expanded != nil && !expandedKemKeyMatches(parsed.expanded, publicKey, parsed.seed) {
		return nil, ruleViolation(kemInvalidPrivateKeyMessage)
	}
	if parsed.embeddedPublicKey != nil && !bytes.Equal(parsed.embeddedPublicKey, publicKey) {
		return nil, ruleViolation("Invalid private key material. The embedded ML-KEM public key does not match the private key.")
	}
	return key, nil
}

// expandedKemKeyMatches checks the parts of an expanded decapsulation key (dkPKE || ek || H(ek) || z) the
// standard library lets us recompute from the seed: the encapsulation key, its hash and z.
func expandedKemKeyMatches(expanded, publicKey, seed []byte) bool {
	tail := expanded[len(expanded)-len(publicKey)-64:]
	return bytes.Equal(tail[:len(publicKey)], publicKey) && bytes.Equal(tail[len(publicKey)+32:], seed[32:])
}

func generateKemPrivateKey(algorithm string) ([]byte, error) {
	if algorithm == AlgorithmMLKEM512 {
		return nil, notImplemented("Generating ML-KEM-512 keys")
	}
	seed, err := randomBytes(kemSeedBytes)
	if err != nil {
		return nil, err
	}
	if _, err := kemFromSeed(algorithm, seed); err != nil {
		return nil, err
	}
	der, err := asn1.Marshal(struct {
		Version    int
		Algorithm  struct{ OID asn1.ObjectIdentifier }
		PrivateKey []byte
	}{
		Algorithm:  struct{ OID asn1.ObjectIdentifier }{kemConfigs[algorithm].oid},
		PrivateKey: append([]byte{0x80, kemSeedBytes}, seed...),
	})
	if err != nil {
		return nil, externalSystem("Failed to encode the ML-KEM private key").WithErrf("generateKemPrivateKey(%s): %w", algorithm, err)
	}
	return der, nil
}

func kemPublicKeySPKI(algorithm string, publicKey []byte) ([]byte, error) {
	der, err := asn1.Marshal(struct {
		Algorithm struct{ OID asn1.ObjectIdentifier }
		PublicKey asn1.BitString
	}{
		Algorithm: struct{ OID asn1.ObjectIdentifier }{kemConfigs[algorithm].oid},
		PublicKey: asn1.BitString{Bytes: publicKey, BitLength: len(publicKey) * 8},
	})
	if err != nil {
		return nil, externalSystem("Failed to encode the ML-KEM public key").WithErrf("kemPublicKeySPKI(%s): %w", algorithm, err)
	}
	return der, nil
}

func kemWrapCipher(algorithm string, sharedSecret, kemCiphertext []byte) (cipher.AEAD, error) {
	kek, err := hkdf.Key(sha256.New, sharedSecret, kemCiphertext, kemWrapInfoPrefix+algorithm, kemWrapKEKBytes)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(kek)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// Encapsulate makes a shared secret for the key's own public key and the ciphertext that carries it.
func (m *KeyMaterial) Encapsulate() (ciphertext, sharedSecret []byte, err error) {
	if err := m.assertUsage(KeyUsageEncapsulateDecapsulate); err != nil {
		return nil, nil, err
	}
	key, err := openKemPrivateKey(m.bytes, m.Algorithm)
	if err != nil {
		return nil, nil, err
	}
	sharedSecret, ciphertext = key.encapsulate()
	return ciphertext, sharedSecret, nil
}

// Decapsulate recovers the shared secret from an ML-KEM ciphertext.
func (m *KeyMaterial) Decapsulate(ciphertext []byte) ([]byte, error) {
	if err := m.assertUsage(KeyUsageEncapsulateDecapsulate); err != nil {
		return nil, err
	}
	config := kemConfigs[m.Algorithm]
	if len(ciphertext) != config.ciphertextBytes {
		return nil, ruleViolation("Invalid ciphertext length for %s. Expected %d bytes, got %d.", config.displayName, config.ciphertextBytes, len(ciphertext))
	}
	key, err := openKemPrivateKey(m.bytes, m.Algorithm)
	if err != nil {
		return nil, err
	}
	sharedSecret, err := key.Decapsulate(ciphertext)
	if err != nil || len(sharedSecret) != kemSharedSecretBytes {
		return nil, externalSystem("Failed to decapsulate with the KMS key").WithErrf("KeyMaterial.Decapsulate(%s): %w", m.Algorithm, err)
	}
	return sharedSecret, nil
}

// WrapKey encrypts plaintext for the key's own public key:
// version || algorithm id || ML-KEM ciphertext || IV || GCM tag || AES-256-GCM ciphertext.
func (m *KeyMaterial) WrapKey(plaintext []byte) ([]byte, error) {
	if err := m.assertUsage(KeyUsageEncapsulateDecapsulate); err != nil {
		return nil, err
	}
	key, err := openKemPrivateKey(m.bytes, m.Algorithm)
	if err != nil {
		return nil, err
	}
	if len(plaintext) == 0 {
		return nil, ruleViolation("Plaintext to wrap cannot be empty.")
	}
	if len(plaintext) > MaxKemWrapPlaintextBytes {
		return nil, ruleViolation("Plaintext to wrap cannot exceed %d bytes.", MaxKemWrapPlaintextBytes)
	}
	sharedSecret, kemCiphertext := key.encapsulate()
	header := append([]byte{kemWrapVersion, kemConfigs[m.Algorithm].algID}, kemCiphertext...)
	aead, err := kemWrapCipher(m.Algorithm, sharedSecret, kemCiphertext)
	if err != nil {
		return nil, externalSystem("Failed to wrap the key").WithErrf("KeyMaterial.WrapKey(%s): %w", m.Algorithm, err)
	}
	iv, err := randomBytes(kemWrapIVBytes)
	if err != nil {
		return nil, err
	}
	sealed := aead.Seal(nil, iv, plaintext, header)
	encrypted, tag := sealed[:len(plaintext)], sealed[len(plaintext):]

	wrapped := make([]byte, 0, len(header)+len(iv)+len(sealed))
	wrapped = append(wrapped, header...)
	wrapped = append(wrapped, iv...)
	wrapped = append(wrapped, tag...)
	return append(wrapped, encrypted...), nil
}

// UnwrapKey reverses WrapKey. Anything wrong with the wrapped key is ErrWrappedKeyInvalid.
func (m *KeyMaterial) UnwrapKey(wrapped []byte) ([]byte, error) {
	if err := m.assertUsage(KeyUsageEncapsulateDecapsulate); err != nil {
		return nil, err
	}
	config := kemConfigs[m.Algorithm]
	overhead := kemWrapHeaderBytes + config.ciphertextBytes + kemWrapIVBytes + kemWrapAuthTagBytes
	if len(wrapped) <= overhead || len(wrapped) > overhead+MaxKemWrapPlaintextBytes {
		return nil, ErrWrappedKeyInvalid
	}
	if wrapped[0] != kemWrapVersion || wrapped[1] != config.algID {
		return nil, ErrWrappedKeyInvalid
	}
	ciphertextEnd := kemWrapHeaderBytes + config.ciphertextBytes
	ivEnd := ciphertextEnd + kemWrapIVBytes
	header, kemCiphertext := wrapped[:ciphertextEnd], wrapped[kemWrapHeaderBytes:ciphertextEnd]
	iv, tag, encrypted := wrapped[ciphertextEnd:ivEnd], wrapped[ivEnd:overhead], wrapped[overhead:]

	sharedSecret, err := m.Decapsulate(kemCiphertext)
	if err != nil {
		return nil, err
	}
	aead, err := kemWrapCipher(m.Algorithm, sharedSecret, kemCiphertext)
	if err != nil {
		return nil, externalSystem("Failed to unwrap the key").WithErrf("KeyMaterial.UnwrapKey(%s): %w", m.Algorithm, err)
	}
	sealed := append(append(make([]byte, 0, len(encrypted)+len(tag)), encrypted...), tag...)
	plaintext, err := aead.Open(nil, iv, sealed, header)
	if err != nil {
		return nil, ErrWrappedKeyInvalid
	}
	return plaintext, nil
}

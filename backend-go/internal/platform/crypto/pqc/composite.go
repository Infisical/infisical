package pqc

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
	"encoding/asn1"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"

	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
)

// Composite signatures (draft-ietf-lamps-pq-composite-sigs) pair ML-DSA with
// a classical algorithm; a signature is valid only if both halves are.
//
//	public key  = ML-DSA public key || classical public key
//	private key = ML-DSA seed (32)  || classical private key
//	signature   = ML-DSA signature  || classical signature
//
// Both halves sign M' = "CompositeAlgorithmSignatures2025" || label || 0x00 || PreHash(message),
// and ML-DSA additionally takes the label as its context string.

type ClassicalAlgorithm string

const (
	ECDSAP256  ClassicalAlgorithm = "ECDSA-P256"
	ECDSAP384  ClassicalAlgorithm = "ECDSA-P384"
	RSA3072PSS ClassicalAlgorithm = "RSA3072-PSS"
	Ed25519    ClassicalAlgorithm = "Ed25519"
)

// MLDSAProfile is the ML-DSA half of a combination.
type MLDSAProfile struct {
	Algorithm       string
	OID             string
	PublicKeyLength int
	SignatureLength int
}

var (
	mldsa44 = MLDSAProfile{Algorithm: MLDSA44, OID: "2.16.840.1.101.3.4.3.17", PublicKeyLength: 1312, SignatureLength: 2420}
	mldsa65 = MLDSAProfile{Algorithm: MLDSA65, OID: "2.16.840.1.101.3.4.3.18", PublicKeyLength: 1952, SignatureLength: 3309}
	mldsa87 = MLDSAProfile{Algorithm: MLDSA87, OID: "2.16.840.1.101.3.4.3.19", PublicKeyLength: 2592, SignatureLength: 4627}
)

var MLDSAProfiles = []MLDSAProfile{mldsa44, mldsa65, mldsa87}

// Combination is one registered composite algorithm. Algorithm is both the
// certificate key algorithm and the signature algorithm name.
type Combination struct {
	Algorithm string
	OID       string
	Label     string
	PreHash   crypto.Hash
	MLDSA     MLDSAProfile
	Classical ClassicalAlgorithm
}

func combination(algorithm string, oidArc int, mldsa MLDSAProfile, preHash crypto.Hash, classical ClassicalAlgorithm) Combination {
	return Combination{
		Algorithm: algorithm,
		OID:       fmt.Sprintf("1.3.6.1.5.5.7.6.%d", oidArc),
		Label:     "COMPSIG-" + algorithm,
		PreHash:   preHash,
		MLDSA:     mldsa,
		Classical: classical,
	}
}

var Combinations = map[string]Combination{
	"MLDSA87-ECDSA-P384-SHA512":  combination("MLDSA87-ECDSA-P384-SHA512", 49, mldsa87, crypto.SHA512, ECDSAP384),
	"MLDSA65-ECDSA-P256-SHA512":  combination("MLDSA65-ECDSA-P256-SHA512", 45, mldsa65, crypto.SHA512, ECDSAP256),
	"MLDSA44-ECDSA-P256-SHA256":  combination("MLDSA44-ECDSA-P256-SHA256", 40, mldsa44, crypto.SHA256, ECDSAP256),
	"MLDSA65-RSA3072-PSS-SHA512": combination("MLDSA65-RSA3072-PSS-SHA512", 41, mldsa65, crypto.SHA512, RSA3072PSS),
	"MLDSA65-Ed25519-SHA512":     combination("MLDSA65-Ed25519-SHA512", 48, mldsa65, crypto.SHA512, Ed25519),
	"MLDSA44-Ed25519-SHA512":     combination("MLDSA44-Ed25519-SHA512", 39, mldsa44, crypto.SHA512, Ed25519),
}

func IsComposite(algorithm string) bool {
	_, ok := Combinations[algorithm]
	return ok
}

const (
	messagePrefix     = "CompositeAlgorithmSignatures2025"
	mldsaSeedLength   = 32
	rsaPSSSaltLength  = 32
	rsaPublicExponent = 65537
	rsaModulusBits    = 3072
)

// Ed25519 points of small order, in both sign encodings. A key on one of them
// verifies signatures no private key made.
var ed25519SmallOrderPoints = func() map[string]bool {
	points := map[string]bool{}
	for _, point := range []string{
		"0000000000000000000000000000000000000000000000000000000000000000",
		"0100000000000000000000000000000000000000000000000000000000000000",
		"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
		"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
		"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	} {
		raw, err := hex.DecodeString(point)
		if err != nil {
			panic(err)
		}
		points[string(raw)] = true
		raw[31] ^= 0x80
		points[string(raw)] = true
	}
	return points
}()

// sec1PrivateKey is an RFC 5915 ECPrivateKey. The composite encoding leaves
// the public key out.
type sec1PrivateKey struct {
	Version    int
	PrivateKey []byte
	Curve      asn1.ObjectIdentifier `asn1:"optional,explicit,tag:0"`
	PublicKey  asn1.BitString        `asn1:"optional,explicit,tag:1"`
}

var (
	oidP256 = asn1.ObjectIdentifier{1, 2, 840, 10045, 3, 1, 7}
	oidP384 = asn1.ObjectIdentifier{1, 3, 132, 0, 34}
)

func (a ClassicalAlgorithm) curve() (elliptic.Curve, asn1.ObjectIdentifier, crypto.Hash, string) {
	if a == ECDSAP384 {
		return elliptic.P384(), oidP384, crypto.SHA384, "P-384"
	}
	return elliptic.P256(), oidP256, crypto.SHA256, "P-256"
}

func (a ClassicalAlgorithm) generate() (crypto.Signer, error) {
	switch a {
	case ECDSAP256, ECDSAP384:
		curve, _, _, _ := a.curve()
		return ecdsa.GenerateKey(curve, rand.Reader)
	case RSA3072PSS:
		return rsa.GenerateKey(rand.Reader, rsaModulusBits)
	case Ed25519:
		_, key, err := ed25519.GenerateKey(rand.Reader)
		return key, err
	default:
		return nil, fmt.Errorf("unsupported composite classical algorithm %q", a)
	}
}

func (a ClassicalAlgorithm) exportPrivateKey(key crypto.Signer) ([]byte, error) {
	switch k := key.(type) {
	case *ecdsa.PrivateKey:
		_, oid, _, _ := a.curve()
		scalar, err := k.Bytes()
		if err != nil {
			return nil, fmt.Errorf("encoding EC private key: %w", err)
		}
		return asn1.Marshal(sec1PrivateKey{Version: 1, PrivateKey: scalar, Curve: oid})
	case *rsa.PrivateKey:
		return x509.MarshalPKCS1PrivateKey(k), nil
	case ed25519.PrivateKey:
		return k.Seed(), nil
	default:
		return nil, fmt.Errorf("unsupported composite classical key %T", key)
	}
}

func (a ClassicalAlgorithm) importPrivateKey(raw []byte) (crypto.Signer, error) {
	switch a {
	case ECDSAP256, ECDSAP384:
		curve, _, _, name := a.curve()
		var parsed sec1PrivateKey
		rest, err := asn1.Unmarshal(raw, &parsed)
		if err != nil {
			return nil, fmt.Errorf("parsing the %s half of the composite key: %w", name, err)
		}
		if len(rest) != 0 {
			return nil, fmt.Errorf("The %s half of the composite key has trailing data after its SEC1 structure", name) //nolint:staticcheck // message matches the TS backend
		}
		key, err := x509.ParseECPrivateKey(raw)
		if err != nil {
			return nil, fmt.Errorf("parsing the %s half of the composite key: %w", name, err)
		}
		if key.Curve != curve {
			return nil, fmt.Errorf("the %s half of the composite key is on another curve", name)
		}
		return key, nil
	case RSA3072PSS:
		key, err := x509.ParsePKCS1PrivateKey(raw)
		if err != nil {
			return nil, fmt.Errorf("parsing the RSA half of the composite key: %w", err)
		}
		if !bytes.Equal(x509.MarshalPKCS1PrivateKey(key), raw) {
			return nil, errors.New("The RSA half of the composite key has trailing data after its PKCS#1 structure") //nolint:staticcheck // message matches the TS backend
		}
		if err := checkRSAParameters(&key.PublicKey); err != nil {
			return nil, err
		}
		return key, nil
	case Ed25519:
		if len(raw) != ed25519.SeedSize {
			return nil, errors.New("The Ed25519 half of the composite private key is not a 32-byte seed") //nolint:staticcheck // message matches the TS backend
		}
		return ed25519.NewKeyFromSeed(raw), nil
	default:
		return nil, fmt.Errorf("unsupported composite classical algorithm %q", a)
	}
}

func checkRSAParameters(key *rsa.PublicKey) error {
	if key.N.BitLen() != rsaModulusBits {
		return fmt.Errorf("The RSA half of the composite key is not a %d-bit key", rsaModulusBits) //nolint:staticcheck // message matches the TS backend
	}
	if key.E < rsaPublicExponent || key.E%2 == 0 {
		return fmt.Errorf("The RSA half of the composite key must use an odd public exponent of at least %d", rsaPublicExponent) //nolint:staticcheck // message matches the TS backend
	}
	return nil
}

func (a ClassicalAlgorithm) importPublicKey(raw []byte) (crypto.PublicKey, error) {
	switch a {
	case ECDSAP256, ECDSAP384:
		curve, _, _, name := a.curve()
		size := (curve.Params().BitSize + 7) / 8
		if len(raw) != 1+2*size || raw[0] != 0x04 {
			return nil, fmt.Errorf("The %s half of the composite public key is not an uncompressed point", name) //nolint:staticcheck // message matches the TS backend
		}
		key, err := ecdsa.ParseUncompressedPublicKey(curve, raw)
		if err != nil {
			return nil, fmt.Errorf("parsing the %s half of the composite public key: %w", name, err)
		}
		return key, nil
	case RSA3072PSS:
		key, err := x509.ParsePKCS1PublicKey(raw)
		if err != nil {
			return nil, fmt.Errorf("parsing the RSA half of the composite public key: %w", err)
		}
		if !bytes.Equal(x509.MarshalPKCS1PublicKey(key), raw) {
			return nil, errors.New("The RSA half of the composite key has trailing data after its PKCS#1 structure") //nolint:staticcheck // message matches the TS backend
		}
		if err := checkRSAParameters(key); err != nil {
			return nil, err
		}
		return key, nil
	case Ed25519:
		if len(raw) != ed25519.PublicKeySize || ed25519SmallOrderPoints[string(raw)] {
			return nil, errors.New("The Ed25519 half of the composite public key is not a valid Ed25519 public key") //nolint:staticcheck // message matches the TS backend
		}
		return ed25519.PublicKey(bytes.Clone(raw)), nil
	default:
		return nil, fmt.Errorf("unsupported composite classical algorithm %q", a)
	}
}

// rawPublicKey is the classical half as it appears in a composite public key:
// the subjectPublicKey bytes of its SPKI.
func rawClassicalPublicKey(public crypto.PublicKey) ([]byte, error) {
	spki, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return nil, fmt.Errorf("encoding classical public key: %w", err)
	}
	return RawKeyFromSPKI(spki)
}

func (a ClassicalAlgorithm) sign(key crypto.Signer, data []byte) ([]byte, error) {
	switch k := key.(type) {
	case *ecdsa.PrivateKey:
		_, _, hash, _ := a.curve()
		return ecdsa.SignASN1(rand.Reader, k, digest(hash, data))
	case *rsa.PrivateKey:
		return rsa.SignPSS(rand.Reader, k, crypto.SHA256, digest(crypto.SHA256, data), &rsa.PSSOptions{SaltLength: rsaPSSSaltLength})
	case ed25519.PrivateKey:
		return ed25519.Sign(k, data), nil
	default:
		return nil, fmt.Errorf("unsupported composite classical key %T", key)
	}
}

func (a ClassicalAlgorithm) verify(key crypto.PublicKey, data, signature []byte) bool {
	switch k := key.(type) {
	case *ecdsa.PublicKey:
		_, _, hash, _ := a.curve()
		return ecdsa.VerifyASN1(k, digest(hash, data), signature)
	case *rsa.PublicKey:
		return rsa.VerifyPSS(k, crypto.SHA256, digest(crypto.SHA256, data), signature, &rsa.PSSOptions{SaltLength: rsaPSSSaltLength}) == nil
	case ed25519.PublicKey:
		return ed25519.Verify(k, data, signature)
	default:
		return false
	}
}

func digest(hash crypto.Hash, data []byte) []byte {
	switch hash {
	case crypto.SHA384:
		sum := sha512.Sum384(data)
		return sum[:]
	case crypto.SHA512:
		sum := sha512.Sum512(data)
		return sum[:]
	default:
		sum := sha256.Sum256(data)
		return sum[:]
	}
}

func (c *Combination) messageRepresentative(message []byte) []byte {
	out := make([]byte, 0, len(messagePrefix)+len(c.Label)+1+c.PreHash.Size())
	out = append(out, messagePrefix...)
	out = append(out, c.Label...)
	out = append(out, 0) // empty application context
	return append(out, digest(c.PreHash, message)...)
}

func (c *Combination) mldsaSeedPKCS8(seed []byte) ([]byte, error) {
	// [0] IMPLICIT OCTET STRING: the seed-only private key form of RFC 9881.
	return EncodePKCS8(c.MLDSA.OID, append([]byte{0x80, mldsaSeedLength}, seed...))
}

func (c *Combination) mldsaPublicKey(ctx context.Context, seed []byte) ([]byte, error) {
	pkcs8, err := c.mldsaSeedPKCS8(seed)
	if err != nil {
		return nil, err
	}
	spki, err := pqcopenssl.DerivePublicKey(ctx, pkcs8)
	if err != nil {
		return nil, err
	}
	return RawKeyFromSPKI(spki)
}

// ComponentSigner signs with the two halves of a composite private key. The
// halves may live in software (NewSoftwareSigner) or in an HSM.
type ComponentSigner interface {
	SignMLDSA(ctx context.Context, messageRepresentative []byte, contextString string) ([]byte, error)
	SignClassical(ctx context.Context, messageRepresentative []byte) ([]byte, error)
}

// Sign produces a composite signature over message.
func (c *Combination) Sign(ctx context.Context, message []byte, signer ComponentSigner) ([]byte, error) {
	representative := c.messageRepresentative(message)
	mldsaSignature, err := signer.SignMLDSA(ctx, representative, c.Label)
	if err != nil {
		return nil, err
	}
	classicalSignature, err := signer.SignClassical(ctx, representative)
	if err != nil {
		return nil, err
	}
	if len(mldsaSignature) != c.MLDSA.SignatureLength || len(classicalSignature) == 0 {
		return nil, fmt.Errorf( //nolint:staticcheck // message matches the TS backend
			"Composite %s signing returned an ML-DSA signature of %d bytes (expected %d) and a classical signature of %d bytes",
			c.Label, len(mldsaSignature), c.MLDSA.SignatureLength, len(classicalSignature),
		)
	}
	return append(mldsaSignature, classicalSignature...), nil
}

type softwareSigner struct {
	combination Combination
	mldsaPKCS8  []byte
	classical   crypto.Signer
}

func (s *softwareSigner) SignMLDSA(ctx context.Context, representative []byte, contextString string) ([]byte, error) {
	return pqcopenssl.Sign(ctx, s.mldsaPKCS8, representative, contextString)
}

func (s *softwareSigner) SignClassical(_ context.Context, representative []byte) ([]byte, error) {
	return s.combination.Classical.sign(s.classical, representative)
}

// NewSoftwareSigner signs with a raw composite private key held in memory.
func (c *Combination) NewSoftwareSigner(rawPrivateKey []byte) (ComponentSigner, error) {
	if len(rawPrivateKey) < mldsaSeedLength {
		return nil, fmt.Errorf("The composite private key is too short for %s", c.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
	mldsaPKCS8, err := c.mldsaSeedPKCS8(rawPrivateKey[:mldsaSeedLength])
	if err != nil {
		return nil, err
	}
	classical, err := c.Classical.importPrivateKey(rawPrivateKey[mldsaSeedLength:])
	if err != nil {
		return nil, err
	}
	return &softwareSigner{combination: *c, mldsaPKCS8: mldsaPKCS8, classical: classical}, nil
}

// Verify reports whether signature is a valid composite signature. A
// malformed key or signature is not valid; an error means the ML-DSA check
// could not be run.
func (c *Combination) Verify(ctx context.Context, rawPublicKey, message, signature []byte) (bool, error) {
	publicKeyLength, signatureLength := c.MLDSA.PublicKeyLength, c.MLDSA.SignatureLength
	if len(rawPublicKey) <= publicKeyLength || len(signature) <= signatureLength {
		return false, nil
	}

	representative := c.messageRepresentative(message)
	classicalKey, err := c.Classical.importPublicKey(rawPublicKey[publicKeyLength:])
	if err != nil {
		return false, nil //nolint:nilerr // a key that cannot be read makes the signature invalid, not the call
	}
	if !c.Classical.verify(classicalKey, representative, signature[signatureLength:]) {
		return false, nil
	}

	mldsaSPKI, err := EncodeSPKI(c.MLDSA.OID, rawPublicKey[:publicKeyLength])
	if err != nil {
		return false, err
	}
	return pqcopenssl.Verify(ctx, mldsaSPKI, signature[:signatureLength], representative, c.Label)
}

// KeyPair is a composite key pair in raw (concatenated) form.
type KeyPair struct {
	RawPublicKey  []byte
	RawPrivateKey []byte
}

func (c *Combination) GenerateKeyPair(ctx context.Context) (KeyPair, error) {
	seed := make([]byte, mldsaSeedLength)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(seed)

	mldsaPublic, err := c.mldsaPublicKey(ctx, seed)
	if err != nil {
		return KeyPair{}, err
	}
	classical, err := c.Classical.generate()
	if err != nil {
		return KeyPair{}, fmt.Errorf("generating %s key: %w", c.Classical, err)
	}
	classicalPublic, err := rawClassicalPublicKey(classical.Public())
	if err != nil {
		return KeyPair{}, err
	}
	classicalPrivate, err := c.Classical.exportPrivateKey(classical)
	if err != nil {
		return KeyPair{}, err
	}
	return KeyPair{
		RawPublicKey:  append(mldsaPublic, classicalPublic...),
		RawPrivateKey: slices.Concat(seed, classicalPrivate),
	}, nil
}

// DerivePublicKey returns the raw composite public key of a raw private key.
func (c *Combination) DerivePublicKey(ctx context.Context, rawPrivateKey []byte) ([]byte, error) {
	if len(rawPrivateKey) < mldsaSeedLength {
		return nil, fmt.Errorf("The composite private key is too short for %s", c.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
	classical, err := c.Classical.importPrivateKey(rawPrivateKey[mldsaSeedLength:])
	if err != nil {
		return nil, err
	}
	mldsaPublic, err := c.mldsaPublicKey(ctx, rawPrivateKey[:mldsaSeedLength])
	if err != nil {
		return nil, err
	}
	classicalPublic, err := rawClassicalPublicKey(classical.Public())
	if err != nil {
		return nil, err
	}
	return append(mldsaPublic, classicalPublic...), nil
}

// BuildPublicKeySPKI joins the SPKIs of the two halves into a composite SPKI.
func (c *Combination) BuildPublicKeySPKI(mldsaSPKI, classicalSPKI []byte) ([]byte, error) {
	mldsaPublic, err := RawKeyFromSPKI(mldsaSPKI)
	if err != nil {
		return nil, fmt.Errorf("parsing ML-DSA public key: %w", err)
	}
	classicalPublic, err := RawKeyFromSPKI(classicalSPKI)
	if err != nil {
		return nil, fmt.Errorf("parsing classical public key: %w", err)
	}
	return EncodeSPKI(c.OID, append(mldsaPublic, classicalPublic...))
}

// SplitPublicKey is a composite public key taken apart.
type SplitPublicKey struct {
	MLDSAPublicKey []byte
	MLDSASPKI      []byte
	ClassicalSPKI  []byte
}

func (c *Combination) SplitPublicKeySPKI(publicKeySPKI []byte) (SplitPublicKey, error) {
	raw, err := RawKeyFromSPKI(publicKeySPKI)
	if err != nil {
		return SplitPublicKey{}, fmt.Errorf("parsing composite public key: %w", err)
	}
	if len(raw) <= c.MLDSA.PublicKeyLength {
		return SplitPublicKey{}, fmt.Errorf("The composite public key is too short for %s", c.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
	mldsaPublic := raw[:c.MLDSA.PublicKeyLength]
	classical, err := c.Classical.importPublicKey(raw[c.MLDSA.PublicKeyLength:])
	if err != nil {
		return SplitPublicKey{}, err
	}
	mldsaSPKI, err := EncodeSPKI(c.MLDSA.OID, mldsaPublic)
	if err != nil {
		return SplitPublicKey{}, err
	}
	classicalSPKI, err := x509.MarshalPKIXPublicKey(classical)
	if err != nil {
		return SplitPublicKey{}, fmt.Errorf("encoding classical public key: %w", err)
	}
	return SplitPublicKey{MLDSAPublicKey: mldsaPublic, MLDSASPKI: mldsaSPKI, ClassicalSPKI: classicalSPKI}, nil
}

// CombinationForSPKI returns the composite algorithm of a public key, if it is one.
func CombinationForSPKI(publicKeySPKI []byte) (Combination, bool) {
	name, ok := SPKIAlgorithm(publicKeySPKI)
	if !ok {
		return Combination{}, false
	}
	c, ok := Combinations[name]
	return c, ok
}

// ImportPrivateKey reads a PKCS#8 composite private key. It returns
// (nil, nil) when the key is well formed but belongs to another algorithm,
// so callers can try the next candidate.
func (c *Combination) ImportPrivateKey(privateKeyPKCS8 []byte) (ComponentSigner, error) {
	var info privateKeyInfo
	rest, err := asn1.Unmarshal(privateKeyPKCS8, &info)
	if err != nil {
		return nil, fmt.Errorf("parsing composite private key: %w", err)
	}
	if info.Algorithm.Algorithm.String() != c.OID {
		return nil, nil
	}
	if len(rest) != 0 {
		return nil, fmt.Errorf("The composite private key for %s has trailing data after its PKCS#8 structure", c.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
	if len(info.Algorithm.Parameters.FullBytes) != 0 {
		return nil, fmt.Errorf("Composite private key for %s must not include algorithm parameters", c.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
	if len(info.PrivateKey) <= mldsaSeedLength {
		return nil, fmt.Errorf("The composite private key is too short for %s", c.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
	return c.NewSoftwareSigner(info.PrivateKey)
}

// PrivateKeyMatches reports whether signer holds the private key of
// publicKeySPKI, by signing a random challenge and verifying it.
func (c *Combination) PrivateKeyMatches(ctx context.Context, signer ComponentSigner, publicKeySPKI []byte) (bool, error) {
	rawPublicKey, err := RawKeyFromSPKI(publicKeySPKI)
	if err != nil {
		return false, fmt.Errorf("parsing composite public key: %w", err)
	}
	challenge := make([]byte, 32)
	_, _ = rand.Read(challenge)
	signature, err := c.Sign(ctx, challenge, signer)
	if err != nil {
		return false, err
	}
	return c.Verify(ctx, rawPublicKey, challenge, signature)
}

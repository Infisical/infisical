// Package sshcert creates SSH key pairs and signs OpenSSH certificates, matching what the TS
// backend produced by running ssh-keygen (backend/src/lib/ssh).
package sshcert

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/infisical/api/internal/platform/errutil"
)

// DefaultClockSkew widens a certificate's validity at both ends, as for X.509 certificates.
const DefaultClockSkew = 2 * time.Minute

const keyComment = "Infisical"

// KeyAlgorithm is the algorithm of a generated key pair.
type KeyAlgorithm string

const (
	KeyRSA2048   KeyAlgorithm = "RSA_2048"
	KeyRSA4096   KeyAlgorithm = "RSA_4096"
	KeyECDSAP256 KeyAlgorithm = "EC_prime256v1"
	KeyECDSAP384 KeyAlgorithm = "EC_secp384r1"
	KeyED25519   KeyAlgorithm = "ED25519"
)

var KeyAlgorithms = []KeyAlgorithm{KeyRSA2048, KeyRSA4096, KeyECDSAP256, KeyECDSAP384, KeyED25519}

// PublicKeyType is the type prefix of an OpenSSH public key line.
type PublicKeyType string

const (
	PublicKeyRSA       PublicKeyType = "ssh-rsa"
	PublicKeyED25519   PublicKeyType = "ssh-ed25519"
	PublicKeyECDSAP256 PublicKeyType = "ecdsa-sha2-nistp256"
	PublicKeyECDSAP384 PublicKeyType = "ecdsa-sha2-nistp384"
)

// CertType is whether a certificate authenticates a user or a host.
type CertType string

const (
	CertUser CertType = "user"
	CertHost CertType = "host"
)

// KeyPair is an authorized_keys line and an OpenSSH private key file.
type KeyPair struct {
	PublicKey  string
	PrivateKey string
}

// CreateKeyPair generates a key pair in the format ssh-keygen writes, commented "Infisical".
func CreateKeyPair(algorithm KeyAlgorithm) (*KeyPair, error) {
	var key crypto.Signer
	var err error
	switch algorithm {
	case KeyRSA2048:
		key, err = rsa.GenerateKey(rand.Reader, 2048)
	case KeyRSA4096:
		key, err = rsa.GenerateKey(rand.Reader, 4096)
	case KeyECDSAP256:
		key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	case KeyECDSAP384:
		key, err = ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	case KeyED25519:
		_, key, err = ed25519.GenerateKey(rand.Reader)
	default:
		return nil, errutil.BadRequest("Failed to produce SSH CA key pair generation command due to unrecognized key algorithm")
	}
	if err != nil {
		return nil, fmt.Errorf("sshcert.CreateKeyPair(%s): %w", algorithm, err)
	}
	publicKey, err := ssh.NewPublicKey(key.Public())
	if err != nil {
		return nil, fmt.Errorf("sshcert.CreateKeyPair(%s): %w", algorithm, err)
	}
	block, err := ssh.MarshalPrivateKey(key, keyComment)
	if err != nil {
		return nil, fmt.Errorf("sshcert.CreateKeyPair(%s): %w", algorithm, err)
	}
	return &KeyPair{PublicKey: authorizedKeyLine(publicKey, keyComment), PrivateKey: string(pem.EncodeToMemory(block))}, nil
}

func authorizedKeyLine(key ssh.PublicKey, comment string) string {
	line := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key)))
	if comment != "" {
		line += " " + comment
	}
	return line + "\n"
}

// InferKeyAlgorithm reads the type of an OpenSSH public key line.
func InferKeyAlgorithm(publicKey string) (PublicKeyType, error) {
	keyType, _, _ := strings.Cut(publicKey, " ")
	switch t := PublicKeyType(keyType); t {
	case PublicKeyRSA, PublicKeyED25519, PublicKeyECDSAP256, PublicKeyECDSAP384:
		return t, nil
	}
	return "", errutil.BadRequest("Unsupported SSH key type '%s'. Allowed types are RSA 2048, RSA 4096, ECDSA P256, ECDSA P384, and ED25519.", keyType)
}

// PublicKeyOf returns the public key line for a private key, as `ssh-keygen -y` prints it.
func PublicKeyOf(privateKey string) (string, error) {
	signer, err := ssh.ParsePrivateKey([]byte(privateKey))
	if err != nil {
		return "", fmt.Errorf("sshcert.PublicKeyOf: %w", err)
	}
	return strings.TrimSpace(authorizedKeyLine(signer.PublicKey(), privateKeyComment(privateKey))), nil
}

// privateKeyComment reads the comment of an unencrypted OpenSSH private key; PEM keys carry none.
func privateKeyComment(privateKey string) string {
	block, _ := pem.Decode([]byte(privateKey))
	const magic = "openssh-key-v1\x00"
	if block == nil || block.Type != "OPENSSH PRIVATE KEY" || !strings.HasPrefix(string(block.Bytes), magic) {
		return ""
	}
	r := wireReader{b: block.Bytes[len(magic):]}
	cipher := r.str()
	r.str() // kdf name
	r.str() // kdf options
	if cipher != "none" || r.uint32() != 1 {
		return ""
	}
	r.str() // public key
	priv := wireReader{b: []byte(r.str())}
	priv.uint32() // check values
	priv.uint32()
	var fields int
	switch priv.str() {
	case ssh.KeyAlgoED25519:
		fields = 2
	case ssh.KeyAlgoECDSA256, ssh.KeyAlgoECDSA384, ssh.KeyAlgoECDSA521:
		fields = 3
	case ssh.KeyAlgoRSA:
		fields = 6
	default:
		return ""
	}
	for range fields {
		priv.str()
	}
	if priv.err {
		return ""
	}
	return priv.str()
}

type wireReader struct {
	b   []byte
	err bool
}

func (r *wireReader) uint32() uint32 {
	if len(r.b) < 4 {
		r.err = true
		return 0
	}
	v := binary.BigEndian.Uint32(r.b)
	r.b = r.b[4:]
	return v
}

func (r *wireReader) str() string {
	n := r.uint32()
	if r.err || uint64(n) > uint64(len(r.b)) {
		r.err = true
		return ""
	}
	s := string(r.b[:n])
	r.b = r.b[n:]
	return s
}

var keyIDPattern = regexp.MustCompile(`^[a-zA-Z0-9\-:.]+$`)

func validateKeyID(keyID string) error {
	if !keyIDPattern.MatchString(keyID) {
		return errutil.BadRequest("Failed to validate Key ID because it can only contain alphanumeric characters and hyphens, with no spaces.")
	}
	if len([]rune(keyID)) > 50 {
		return errutil.BadRequest("keyId can only be up to 50 characters long.")
	}
	return nil
}

func parsePublicKey(publicKey string) (ssh.PublicKey, string, error) {
	if _, err := InferKeyAlgorithm(publicKey); err != nil {
		return nil, "", err
	}
	key, comment, _, _, err := ssh.ParseAuthorizedKey([]byte(publicKey))
	if err != nil {
		return nil, "", errutil.BadRequest("Failed to validate SSH public key format: could not be parsed.")
	}
	return key, comment, nil
}

// CertRequest is a certificate to sign. TTL is the requested lifetime, rounded up to whole seconds.
type CertRequest struct {
	CAPrivateKey    string
	ClientPublicKey string
	KeyID           string
	Principals      []string
	TTL             time.Duration
	CertType        CertType
	// ClockSkew widens validity at both ends; DefaultClockSkew when zero.
	ClockSkew time.Duration
	// EnforceExactExpiry keeps the expiry at issuance + TTL when the TTL is the only access boundary.
	// The start is still backdated, since that cannot extend access past the boundary.
	EnforceExactExpiry bool
}

// Cert is a signed certificate file.
type Cert struct {
	SerialNumber    string
	SignedPublicKey string
	TTLSeconds      int64
}

// userExtensions are what ssh-keygen grants a user certificate by default.
var userExtensions = map[string]string{
	"permit-X11-forwarding": "", "permit-agent-forwarding": "", "permit-port-forwarding": "",
	"permit-pty": "", "permit-user-rc": "",
}

// CreateCert signs a certificate valid from now - skew to now + TTL (+ skew unless the expiry is exact).
func CreateCert(now time.Time, in CertRequest) (*Cert, error) {
	ttl := int64(math.Ceil(in.TTL.Seconds()))
	if ttl <= 0 {
		return nil, errutil.BadRequest("Failed to create SSH certificate due to missing TTL")
	}
	skew := in.ClockSkew
	if skew == 0 {
		skew = DefaultClockSkew
	}
	if skew < 0 || skew%time.Second != 0 {
		return nil, errutil.BadRequest("Failed to create SSH certificate due to a clock skew that is not a whole number of seconds above zero")
	}
	if err := validateKeyID(in.KeyID); err != nil {
		return nil, err
	}
	publicKey, comment, err := parsePublicKey(in.ClientPublicKey)
	if err != nil {
		return nil, err
	}
	caSigner, err := ssh.ParsePrivateKey([]byte(in.CAPrivateKey))
	if err != nil {
		return nil, fmt.Errorf("sshcert.CreateCert: parsing CA key: %w", err)
	}
	// An RSA CA signs with SHA-512 as ssh-keygen does; the library default would be SHA-1.
	if algorithmSigner, ok := caSigner.(ssh.AlgorithmSigner); ok && caSigner.PublicKey().Type() == ssh.KeyAlgoRSA {
		if caSigner, err = ssh.NewSignerWithAlgorithms(algorithmSigner, []string{ssh.KeyAlgoRSASHA512}); err != nil {
			return nil, fmt.Errorf("sshcert.CreateCert: %w", err)
		}
	}

	serial := make([]byte, 8)
	if _, err := rand.Read(serial); err != nil {
		return nil, fmt.Errorf("sshcert.CreateCert: %w", err)
	}
	serial[0] &= 0x7f
	validity := time.Duration(ttl) * time.Second
	if !in.EnforceExactExpiry {
		validity += skew
	}
	cert := &ssh.Certificate{
		Key: publicKey, Serial: binary.BigEndian.Uint64(serial), KeyId: in.KeyID, ValidPrincipals: in.Principals,
		CertType: ssh.UserCert, ValidAfter: uint64(now.Add(-skew).Unix()), ValidBefore: uint64(now.Add(validity).Unix()),
	}
	if in.CertType == CertHost {
		cert.CertType = ssh.HostCert
	} else {
		cert.Permissions.Extensions = userExtensions
	}
	if err := cert.SignCert(rand.Reader, caSigner); err != nil {
		return nil, fmt.Errorf("sshcert.CreateCert: %w", err)
	}
	return &Cert{SerialNumber: strconv.FormatUint(cert.Serial, 10), SignedPublicKey: authorizedKeyLine(cert, comment), TTLSeconds: ttl}, nil
}

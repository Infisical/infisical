package providers

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	sshLeaseMaxTTL  = 7 * 24 * time.Hour
	sshClockSkew    = 2 * time.Minute
	sshKeyComment   = "Infisical"
	sshDefaultAlgID = "ED25519"
)

var sshKeyAlgorithms = []string{"RSA_2048", "RSA_4096", "EC_prime256v1", "EC_secp384r1", "ED25519"}

var supportedSSHKeyTypes = map[string]bool{
	"ssh-rsa": true, "ssh-ed25519": true, "ecdsa-sha2-nistp256": true, "ecdsa-sha2-nistp384": true,
}

// SSH signs short-lived user certificates with a CA key pair generated for the dynamic secret.
// Certificates expire on their own, so revoke and renew do nothing.
type SSH struct {
	Now func() time.Time
}

func (p SSH) now() time.Time {
	if p.Now != nil {
		return p.Now()
	}
	return time.Now()
}

func assertSSHTTL(ttl, label string) error {
	if ttl == "" {
		return nil
	}
	d, err := models.MustParseTTL(ttl)
	if err != nil {
		return err
	}
	if d > sshLeaseMaxTTL {
		return errutil.BadRequest("SSH %s must be 7 days or less", label)
	}
	return nil
}

func sshAlgorithm(in Inputs, key string) (string, error) {
	v, present := in[key]
	if !present || v == nil {
		return sshDefaultAlgID, nil
	}
	s, _ := v.(string)
	for _, a := range sshKeyAlgorithms {
		if s == a {
			return s, nil
		}
	}
	return "", errutil.Invalid("Invalid enum value. Expected 'RSA_2048' | 'RSA_4096' | 'EC_prime256v1' | 'EC_secp384r1' | 'ED25519'", key)
}

func sshPrincipals(in Inputs) ([]string, error) {
	raw, ok := in["principals"].([]any)
	if !ok {
		return nil, errutil.Invalid("Required", "principals")
	}
	if len(raw) == 0 {
		return nil, errutil.Invalid("Array must contain at least 1 element(s)", "principals")
	}
	out := make([]string, len(raw))
	for i, v := range raw {
		s, isStr := v.(string)
		s = strings.TrimSpace(s)
		if !isStr || s == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", "principals", i)
		}
		out[i] = s
	}
	return out, nil
}

func (p SSH) ValidateInputs(_ context.Context, in Inputs, meta ValidateMeta) (Inputs, error) {
	if err := assertSSHTTL(meta.DefaultTTL, "default TTL"); err != nil {
		return nil, err
	}
	if err := assertSSHTTL(meta.MaxTTL, "max TTL"); err != nil {
		return nil, err
	}
	principals, err := sshPrincipals(in)
	if err != nil {
		return nil, err
	}
	keyAlgorithm, err := sshAlgorithm(in, "keyAlgorithm")
	if err != nil {
		return nil, err
	}
	caKeyAlgorithm, err := sshAlgorithm(in, "caKeyAlgorithm")
	if err != nil {
		return nil, err
	}
	caPrivateKey, _ := in["caPrivateKey"].(string)
	caPublicKey, _ := in["caPublicKey"].(string)
	hasCA := caPrivateKey != "" && caPublicKey != ""
	if hasCA {
		if err := assertSupportedSSHKeyType(caPublicKey); err != nil {
			return nil, err
		}
	}
	storedCAAlgorithm := caKeyAlgorithm
	if meta.PreviousInputs != nil {
		if storedCAAlgorithm, err = sshAlgorithm(meta.PreviousInputs, "caKeyAlgorithm"); err != nil {
			return nil, err
		}
	}
	if !hasCA || storedCAAlgorithm != caKeyAlgorithm {
		caPrivateKey, caPublicKey, err = newSSHKeyPair(caKeyAlgorithm)
		if err != nil {
			return nil, err
		}
	}
	principalList := make([]any, len(principals))
	for i, s := range principals {
		principalList[i] = s
	}
	return Inputs{
		"caPrivateKey": caPrivateKey, "caPublicKey": caPublicKey, "principals": principalList,
		"keyAlgorithm": keyAlgorithm, "caKeyAlgorithm": caKeyAlgorithm,
	}, nil
}

func assertSupportedSSHKeyType(publicKey string) error {
	keyType, _, _ := strings.Cut(publicKey, " ")
	if !supportedSSHKeyTypes[keyType] {
		return errutil.BadRequest("Unsupported SSH key type '%s'. Allowed types are RSA 2048, RSA 4096, ECDSA P256, ECDSA P384, and ED25519.", keyType)
	}
	return nil
}

// ValidateConnection has no remote system to reach; with a stored CA it checks the key pair matches.
func (p SSH) ValidateConnection(_ context.Context, in Inputs, _ string) error {
	caPrivateKey, hasPrivate := in["caPrivateKey"].(string)
	caPublicKey, hasPublic := in["caPublicKey"].(string)
	if !hasPrivate || !hasPublic {
		_, err := sshPrincipals(in)
		return err
	}
	signer, err := ssh.ParsePrivateKey([]byte(caPrivateKey))
	if err != nil {
		return errutil.BadRequest("SSH CA key pair validation failed: derived public key does not match stored public key")
	}
	derived := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(signer.PublicKey())))
	if firstTwoFields(derived) != firstTwoFields(caPublicKey) {
		return errutil.BadRequest("SSH CA key pair validation failed: derived public key does not match stored public key")
	}
	return nil
}

func firstTwoFields(key string) string {
	fields := strings.Fields(key)
	if len(fields) > 2 {
		fields = fields[:2]
	}
	return strings.Join(fields, " ")
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

func slugifyKeyID(name string) string {
	return strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(name), "-"), "-")
}

func (p SSH) Create(_ context.Context, req CreateRequest) (*Issued, error) {
	now := p.now()
	ttl := req.ExpireAt.Sub(now)
	if ttl > sshLeaseMaxTTL {
		return nil, errutil.BadRequest("SSH lease TTL must be 7 days or less")
	}
	var requested []string
	if req.Config != nil {
		requested = req.Config.Principals
	}
	if len(requested) == 0 {
		return nil, errutil.BadRequest("SSH lease requires at least one principal in config.principals")
	}
	allowed := map[string]bool{}
	for _, s := range strList(req.Inputs, "principals") {
		allowed[s] = true
	}
	var invalid []string
	for _, s := range requested {
		if !allowed[s] {
			invalid = append(invalid, s)
		}
	}
	if len(invalid) > 0 {
		return nil, errutil.BadRequest("Requested principals not in allowed list: %s", strings.Join(invalid, ", "))
	}
	caSigner, err := ssh.ParsePrivateKey([]byte(str(req.Inputs, "caPrivateKey")))
	if err != nil {
		return nil, errutil.BadRequest("Failed to parse SSH CA private key")
	}
	privateKey, publicKey, err := newSSHKeyPair(str(req.Inputs, "keyAlgorithm"))
	if err != nil {
		return nil, err
	}
	clientKey, _, _, _, err := ssh.ParseAuthorizedKey([]byte(publicKey))
	if err != nil {
		return nil, fmt.Errorf("parse generated SSH public key: %w", err)
	}
	ttlSeconds := int64((ttl + time.Second - 1) / time.Second)
	if ttlSeconds <= 0 {
		return nil, errutil.BadRequest("Failed to create SSH certificate due to missing TTL")
	}
	serial, err := sshSerial()
	if err != nil {
		return nil, err
	}
	// the certificate's expiry is the only thing ending the lease, so only its start is backdated
	cert := &ssh.Certificate{
		Key: clientKey, Serial: serial, CertType: ssh.UserCert, KeyId: "infisical-" + slugifyKeyID(req.Identity.Name),
		ValidPrincipals: requested,
		ValidAfter:      uint64(now.Add(-sshClockSkew).Unix()),
		ValidBefore:     uint64(now.Unix() + ttlSeconds),
		Permissions: ssh.Permissions{Extensions: map[string]string{
			"permit-X11-forwarding": "", "permit-agent-forwarding": "", "permit-port-forwarding": "",
			"permit-pty": "", "permit-user-rc": "",
		}},
	}
	certSigner := caSigner
	if caSigner.PublicKey().Type() == ssh.KeyAlgoRSA {
		if algSigner, ok := caSigner.(ssh.AlgorithmSigner); ok {
			certSigner, err = ssh.NewSignerWithAlgorithms(algSigner, []string{ssh.KeyAlgoRSASHA512})
			if err != nil {
				return nil, err
			}
		}
	}
	if err := cert.SignCert(rand.Reader, certSigner); err != nil {
		return nil, fmt.Errorf("sign SSH certificate: %w", err)
	}
	signed := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(cert))) + " " + sshKeyComment + "\n"
	return &Issued{
		EntityID: strconv.FormatUint(serial, 10),
		Data:     map[string]any{"PRIVATE_KEY": privateKey, "SIGNED_KEY": signed},
	}, nil
}

func sshSerial() (uint64, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return 0, err
	}
	b[0] &= 0x7f
	return binary.BigEndian.Uint64(b[:]), nil
}

// newSSHKeyPair returns an OpenSSH private key and its authorized_keys line, as ssh-keygen writes them.
func newSSHKeyPair(algorithm string) (privateKey, publicKey string, err error) {
	var key crypto.Signer
	switch algorithm {
	case "RSA_2048":
		key, err = rsa.GenerateKey(rand.Reader, 2048)
	case "RSA_4096":
		key, err = rsa.GenerateKey(rand.Reader, 4096)
	case "EC_prime256v1":
		key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	case "EC_secp384r1":
		key, err = ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	case "ED25519":
		_, key, err = ed25519.GenerateKey(rand.Reader)
	default:
		return "", "", errutil.BadRequest("Failed to produce SSH CA key pair generation command due to unrecognized key algorithm")
	}
	if err != nil {
		return "", "", fmt.Errorf("generate SSH key: %w", err)
	}
	block, err := ssh.MarshalPrivateKey(key, sshKeyComment)
	if err != nil {
		return "", "", fmt.Errorf("marshal SSH private key: %w", err)
	}
	sshPublic, err := ssh.NewPublicKey(key.Public())
	if err != nil {
		return "", "", fmt.Errorf("marshal SSH public key: %w", err)
	}
	publicLine := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(sshPublic))) + " " + sshKeyComment + "\n"
	return string(pem.EncodeToMemory(block)), publicLine, nil
}

func (SSH) Revoke(_ context.Context, req RevokeRequest) (string, error) { return req.EntityID, nil }

func (SSH) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (SSH) PersistedLeaseFields() []string { return nil }

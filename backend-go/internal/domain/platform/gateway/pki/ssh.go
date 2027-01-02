package pki

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

// sshKeyComment is the comment on every generated key and certificate.
const sshKeyComment = "Infisical"

type sshKeyPair struct {
	// PublicKey is an authorized_keys line and PrivateKey an OpenSSH private key file.
	PublicKey  string
	PrivateKey string
}

func authorizedKeyLine(key ssh.PublicKey) string {
	return strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key))) + " " + sshKeyComment + "\n"
}

func newSSHKeyPair() (*sshKeyPair, error) {
	key, err := rsa.GenerateKey(rand.Reader, rsaKeyBits)
	if err != nil {
		return nil, err
	}
	publicKey, err := ssh.NewPublicKey(&key.PublicKey)
	if err != nil {
		return nil, err
	}
	block, err := ssh.MarshalPrivateKey(key, sshKeyComment)
	if err != nil {
		return nil, err
	}
	return &sshKeyPair{PublicKey: authorizedKeyLine(publicKey), PrivateKey: string(pem.EncodeToMemory(block))}, nil
}

// userCertExtensions are what ssh-keygen grants a user certificate by default.
var userCertExtensions = map[string]string{
	"permit-X11-forwarding": "", "permit-agent-forwarding": "", "permit-port-forwarding": "",
	"permit-pty": "", "permit-user-rc": "",
}

type sshCertRequest struct {
	caPrivateKey string
	publicKey    string
	keyID        string
	principals   []string
	certType     uint32
	ttl          time.Duration
}

// signSSHCert returns the certificate file for publicKey, valid for ttl widened by the clock
// skew at both ends.
func signSSHCert(now time.Time, in sshCertRequest) (string, error) {
	caSigner, err := ssh.ParsePrivateKey([]byte(in.caPrivateKey))
	if err != nil {
		return "", fmt.Errorf("pki: parsing SSH CA key: %w", err)
	}
	// An RSA CA signs with SHA-512 as ssh-keygen does; the default would be SHA-1.
	if algorithmSigner, ok := caSigner.(ssh.AlgorithmSigner); ok && caSigner.PublicKey().Type() == ssh.KeyAlgoRSA {
		if caSigner, err = ssh.NewSignerWithAlgorithms(algorithmSigner, []string{ssh.KeyAlgoRSASHA512}); err != nil {
			return "", err
		}
	}
	publicKey, _, _, _, err := ssh.ParseAuthorizedKey([]byte(in.publicKey))
	if err != nil {
		return "", fmt.Errorf("pki: parsing SSH public key: %w", err)
	}
	serial := make([]byte, 8)
	if _, err := rand.Read(serial); err != nil {
		return "", err
	}
	serial[0] &= 0x7f

	certificate := &ssh.Certificate{
		Key: publicKey, Serial: binary.BigEndian.Uint64(serial), CertType: in.certType,
		KeyId: in.keyID, ValidPrincipals: in.principals,
		ValidAfter:  uint64(now.Add(-certClockSkew).Unix()),
		ValidBefore: uint64(now.Add(in.ttl + certClockSkew).Unix()),
	}
	if in.certType == ssh.UserCert {
		certificate.Permissions.Extensions = userCertExtensions
	}
	if err := certificate.SignCert(rand.Reader, caSigner); err != nil {
		return "", err
	}
	return authorizedKeyLine(certificate), nil
}

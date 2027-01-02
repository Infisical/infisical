package service

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"strings"

	"github.com/google/uuid"
	"golang.org/x/crypto/ssh"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	sshCAKeyAlgorithm = "ed25519"
	sshCAKeyComment   = "Infisical"
)

// sshCAMetadata is an SSH account's internal metadata: the CA key pair that signs its session certificates.
type sshCAMetadata struct {
	CAPrivateKey   string `json:"caPrivateKey"`
	CAPublicKey    string `json:"caPublicKey"`
	CAKeyAlgorithm string `json:"caKeyAlgorithm"`
}

// SSHCA is an SSH account's certificate authority. KeyAlgorithm is set only when this call created it.
type SSHCA struct {
	ProjectID    string
	PublicKey    string
	Created      bool
	KeyAlgorithm string
}

// GetOrCreateSSHCA returns the account's CA public key, generating an Ed25519 CA on first use.
func (s *Service) GetOrCreateSSHCA(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*SSHCA, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	d, err := s.deps.Store.FindDetail(ctx, id)
	if err != nil {
		return nil, err
	}
	if d == nil || !d.Account.BelongsTo(projectID) {
		return nil, errutil.NotFound("%s", models.NotFoundMessage(id))
	}
	if err := s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, id, d.Account.FolderID(), ActionEditAccounts); err != nil {
		return nil, err
	}
	if d.Template.Type != accounttype.SSH {
		return nil, errutil.BadRequest("SSH certificate authorities are only available for SSH accounts")
	}
	if existing, err := s.sshCA(ctx, projectID, d.Account.EncryptedInternalMetadata()); err != nil {
		return nil, err
	} else if existing != nil && existing.CAPublicKey != "" {
		return &SSHCA{ProjectID: projectID, PublicKey: existing.CAPublicKey}, nil
	}

	meta, err := newSSHCA()
	if err != nil {
		return nil, errutil.InternalServer("Failed to generate SSH CA key pair").WithErrf("account.GetOrCreateSSHCA(id=%s): %w", id, err)
	}
	plain, err := json.Marshal(meta)
	if err != nil {
		return nil, errutil.InternalServer("Failed to generate SSH CA key pair").WithErrf("account.GetOrCreateSSHCA: %w", err)
	}
	blob, err := s.deps.Secrets.Encrypt(ctx, projectID, plain)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Store.SetInternalMetadata(ctx, id, blob); err != nil {
		return nil, err
	}
	return &SSHCA{ProjectID: projectID, PublicKey: meta.CAPublicKey, Created: true, KeyAlgorithm: sshCAKeyAlgorithm}, nil
}

// sshCA reads stored CA metadata; metadata that does not parse counts as absent, like the TS safeParse.
func (s *Service) sshCA(ctx context.Context, projectID string, blob []byte) (*sshCAMetadata, error) {
	if len(blob) == 0 {
		return nil, nil
	}
	plain, err := s.deps.Secrets.Decrypt(ctx, projectID, blob)
	if err != nil {
		return nil, err
	}
	var meta sshCAMetadata
	if json.Unmarshal(plain, &meta) != nil || meta.CAPrivateKey == "" || meta.CAKeyAlgorithm == "" {
		return nil, nil
	}
	return &meta, nil
}

// newSSHCA generates the key pair in the files ssh-keygen -t ed25519 -C Infisical writes.
func newSSHCA() (*sshCAMetadata, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		return nil, err
	}
	block, err := ssh.MarshalPrivateKey(priv, sshCAKeyComment)
	if err != nil {
		return nil, err
	}
	publicKey := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(sshPub))) + " " + sshCAKeyComment + "\n"
	return &sshCAMetadata{CAPrivateKey: string(pem.EncodeToMemory(block)), CAPublicKey: publicKey,
		CAKeyAlgorithm: sshCAKeyAlgorithm}, nil
}

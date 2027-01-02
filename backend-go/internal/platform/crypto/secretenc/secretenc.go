// Package secretenc decrypts rows written under the original end-to-end
// encryption scheme: secrets, secret versions and integration credentials of
// projects that predate KMS.
//
// Each project has a symmetric project key. Every member holds a copy sealed
// to their public key by the member who shared it (the sender). Row fields
// are AES-256-GCM ciphertexts under the project key, stored as separate
// base64 ciphertext, IV and tag columns.
package secretenc

import (
	"errors"

	"github.com/infisical/api/internal/platform/crypto/asymmetric"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
)

// ErrSenderPublicKeyMissing means the member who shared the project key no
// longer has a public key, so the recipient's copy cannot be opened.
var ErrSenderPublicKeyMissing = errors.New("Latest key sender public key not found") //nolint:staticcheck // message matches the TS backend

// SealedProjectKey is a member's copy of the project key (a project_keys row).
type SealedProjectKey struct {
	EncryptedKey    string
	Nonce           string
	SenderPublicKey string
}

// Field is one encrypted column triple.
type Field struct {
	Ciphertext string
	IV         string
	Tag        string
}

// Decryptor opens fields with one project key.
type Decryptor struct {
	projectKey []byte
}

// Open unseals the project key with the recipient's private key.
func Open(sealed SealedProjectKey, privateKey string) (*Decryptor, error) {
	if sealed.SenderPublicKey == "" {
		return nil, ErrSenderPublicKeyMissing
	}
	projectKey, err := asymmetric.Decrypt(asymmetric.DecryptInput{
		Ciphertext: sealed.EncryptedKey,
		Nonce:      sealed.Nonce,
		PublicKey:  sealed.SenderPublicKey,
		PrivateKey: privateKey,
	})
	if err != nil {
		return nil, err
	}
	// The key is used as text, byte for byte, never decoded.
	return &Decryptor{projectKey: []byte(projectKey)}, nil
}

// Field decrypts one field. A field with any part missing was never set
// (optional columns such as the secret comment) and decrypts to "".
func (d *Decryptor) Field(field Field) (string, error) {
	if field.Ciphertext == "" || field.IV == "" || field.Tag == "" {
		return "", nil
	}
	return symmetric.DecryptWithRawKey(symmetric.Encrypted{Ciphertext: field.Ciphertext, IV: field.IV, Tag: field.Tag}, d.projectKey)
}

// Secret is the decrypted content of a secret or secret version row.
type Secret struct {
	Key     string
	Value   string
	Comment string
}

// Secret decrypts the three fields of a secret or secret version row.
func (d *Decryptor) Secret(key, value, comment Field) (Secret, error) {
	fields, err := d.fields(key, value, comment)
	if err != nil {
		return Secret{}, err
	}
	return Secret{Key: fields[0], Value: fields[1], Comment: fields[2]}, nil
}

// IntegrationAuth is the decrypted content of an integration credential row.
type IntegrationAuth struct {
	Access   string
	AccessID string
	Refresh  string
}

// IntegrationAuth decrypts the three fields of an integration credential row.
func (d *Decryptor) IntegrationAuth(access, accessID, refresh Field) (IntegrationAuth, error) {
	fields, err := d.fields(access, accessID, refresh)
	if err != nil {
		return IntegrationAuth{}, err
	}
	return IntegrationAuth{Access: fields[0], AccessID: fields[1], Refresh: fields[2]}, nil
}

func (d *Decryptor) fields(fields ...Field) ([]string, error) {
	out := make([]string, len(fields))
	for i, field := range fields {
		plaintext, err := d.Field(field)
		if err != nil {
			return nil, err
		}
		out[i] = plaintext
	}
	return out, nil
}

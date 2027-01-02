package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

// hashEncryptedCredentials identifies stored credentials without revealing them.
func hashEncryptedCredentials(encrypted []byte) string {
	sum := sha256.Sum256(encrypted)
	return hex.EncodeToString(sum[:])
}

func (s *Service) encryptJSON(ctx context.Context, scope models.Scope, value any) ([]byte, error) {
	plaintext, err := json.Marshal(value)
	if err != nil {
		return nil, errutil.InternalServer("Failed to encrypt app connection").WithErrf("appconnection.encryptJSON: %w", err)
	}
	return s.deps.Cipher.Encrypt(ctx, scope, plaintext)
}

func (s *Service) decryptCredentials(ctx context.Context, connection *models.AppConnection) (models.Credentials, error) {
	plaintext, err := s.deps.Cipher.Decrypt(ctx, connection.Scope(), connection.EncryptedCredentials())
	if err != nil {
		return nil, err
	}
	var credentials models.Credentials
	if err := json.Unmarshal(plaintext, &credentials); err != nil {
		return nil, errutil.InternalServer("Failed to read app connection credentials").WithErrf("appconnection.decryptCredentials(id=%s): %w", connection.ID(), err)
	}
	return credentials, nil
}

// reveal decrypts a connection. Callers check permission first, so a refused request never decrypts anything.
func (s *Service) reveal(ctx context.Context, connection *models.AppConnection) (*models.Revealed, error) {
	rec := connection.Record()
	credentials, err := s.decryptCredentials(ctx, connection)
	if err != nil {
		return nil, err
	}
	revealed := &models.Revealed{Record: rec, Credentials: credentials, CredentialsHash: hashEncryptedCredentials(rec.EncryptedCredentials)}
	if rec.EncryptedConfiguration != nil {
		plaintext, err := s.deps.Cipher.Decrypt(ctx, connection.Scope(), rec.EncryptedConfiguration)
		if err != nil {
			return nil, err
		}
		if err := json.Unmarshal(plaintext, &revealed.Configuration); err != nil {
			return nil, errutil.InternalServer("Failed to read app connection configuration").WithErrf("appconnection.reveal(id=%s): %w", rec.ID, err)
		}
	}
	return revealed, nil
}

func (s *Service) revealListing(ctx context.Context, listing models.Listing) (*models.Revealed, error) {
	revealed, err := s.reveal(ctx, listing.Connection)
	if err != nil {
		return nil, err
	}
	revealed.Project = listing.Project
	if rotation := listing.Rotation; rotation != nil {
		revealed.Rotation = &models.RevealedRotation{
			RotationInterval: rotation.RotationInterval, RotateAtUTCHours: rotation.RotateAtUTCHours,
			RotateAtUTCMinutes: rotation.RotateAtUTCMinutes, RotationStatus: rotation.RotationStatus, NextRotationAt: rotation.NextRotationAt,
		}
		if rotation.EncryptedLastRotationMessage != nil {
			plaintext, err := s.deps.Cipher.Decrypt(ctx, listing.Connection.Scope(), rotation.EncryptedLastRotationMessage)
			if err != nil {
				return nil, err
			}
			message := string(plaintext)
			revealed.Rotation.LastRotationMessage = &message
		}
	}
	return revealed, nil
}

// withFederatedCredential adds, for connections returned to a user, the values they register with
// the cloud provider so it trusts tokens Infisical signs for the connection.
func (s *Service) withFederatedCredential(connection *models.Revealed) *models.Revealed {
	definition, ok := registry.Get(connection.App)
	if !ok || definition.Federated == nil {
		return connection
	}
	if federated := definition.Federated(s.deps.Providers, connection); federated != nil {
		credentials := make(models.Credentials, len(connection.Credentials)+1)
		for key, value := range connection.Credentials {
			credentials[key] = value
		}
		credentials["federatedCredential"] = federated
		connection.Credentials = credentials
	}
	return connection
}

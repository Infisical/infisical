package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// SSHCAPublicKey returns the public key of an SSH dynamic secret's certificate authority.
func (s *Service) SSHCAPublicKey(ctx context.Context, actor *auth.Identity, dynamicSecretID uuid.UUID) (string, error) {
	ds, err := s.deps.Store.FindByID(ctx, dynamicSecretID)
	if err != nil {
		return "", err
	}
	if ds == nil {
		return "", errutil.NotFound("Dynamic secret with ID '%s' not found", dynamicSecretID)
	}
	if ds.Type() != models.ProviderSSH {
		return "", errutil.BadRequest("Dynamic secret is not an SSH type")
	}
	folder, err := s.deps.Folders.FindByID(ctx, ds.FolderID())
	if err != nil {
		return "", err
	}
	if folder == nil {
		return "", errutil.NotFound("Dynamic secret folder not found")
	}
	secretPath := folder.Path
	if secretPath == "" {
		secretPath = "/"
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, folder.ProjectID)
	if err != nil {
		return "", err
	}
	if err := ability.Assert(ActionEditRootCredential, folder.Environment, secretPath, ds.Metadata()); err != nil {
		return "", err
	}
	inputs, err := s.decryptInputs(ctx, folder.ProjectID, ds)
	if err != nil {
		return "", err
	}
	key, _ := inputs["caPublicKey"].(string)
	if key == "" {
		return "", errutil.BadRequest("SSH dynamic secret has no CA public key")
	}
	return key, nil
}

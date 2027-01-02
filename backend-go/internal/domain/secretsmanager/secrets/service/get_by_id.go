package service

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	permsecretsvc "github.com/infisical/api/internal/platform/permission/secretmanager"
)

// SecretByID is a secret read by ID together with the project it belongs to.
type SecretByID struct {
	ProcessedSecret
	ProjectID string
}

// GetByID follows secretV2BridgeService.getSecretById: lookup, folder, permission, then personal ownership.
func (s *Service) GetByID(ctx context.Context, actor *auth.Identity, secretID uuid.UUID, viewSecretValue bool) (*SecretByID, error) {
	var (
		folderID    uuid.UUID
		key, typ    string
		userID      *uuid.UUID
		projectID   string
		environment string
	)
	err := s.db.Replica().QueryRow(ctx, `
		SELECT s."folderId", s.key, s.type, s."userId", e."projectId", e.slug
		FROM secrets_v2 s
		JOIN secret_folders f ON f.id = s."folderId"
		JOIN project_environments e ON e.id = f."envId"
		WHERE s.id = $1`, secretID).Scan(&folderID, &key, &typ, &userID, &projectID, &environment)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errutil.NotFound("Secret with ID '%s' not found", secretID).WithName("GetSecretById")
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret").WithErrf("GetByID(id=%s): %w", secretID, err)
	}
	folders, err := s.secretFolderService.LoadFolders(ctx, projectID, nil)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load folders").WithErrf("GetByID: %w", err)
	}
	secretPath, ok := folders.GetPathByID(folderID)
	if !ok {
		return nil, errutil.NotFound("Folder with id '%s' not found", folderID).WithName("GetSecretById")
	}
	secret, err := s.FindByKey(ctx, folderID, key, typ, userID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret").WithErrf("GetByID: %w", err)
	}
	if secret == nil {
		return nil, errutil.NotFound("Secret with ID '%s' not found", secretID).WithName("GetSecretById")
	}
	ability, err := s.permission.SecretAbility(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	tags := make([]string, 0, len(secret.Tags))
	for _, tag := range secret.Tags {
		tags = append(tags, tag.Slug)
	}
	checker := permsecretsvc.NewSecretAccessChecker(ability)
	if viewSecretValue && !checker.CanReadSecretValue(environment, secretPath, key, tags) {
		return nil, forbidden("readValue")
	}
	if !viewSecretValue && !checker.CanDescribeSecret(environment, secretPath, key, tags) {
		return nil, forbidden("describeSecret")
	}
	if typ == "personal" && (userID == nil || *userID != actor.ActorID) {
		return nil, errutil.Forbidden("You are not allowed to access this secret").WithName("GetSecretById")
	}
	cipherPair, err := s.kmsService.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, errutil.InternalServer("Failed to get decryption key").WithErrf("GetByID: %w", err)
	}
	raw, display, comment, metadata, _ := DecryptSecretFields(secret, cipherPair, !viewSecretValue)
	return &SecretByID{
		ProjectID: projectID,
		ProcessedSecret: ProcessedSecret{
			Secret: secret, SecretPath: secretPath, Environment: environment, RawValue: raw, Value: display,
			Comment: comment, Metadata: metadata, ValueHidden: !viewSecretValue,
		},
	}, nil
}

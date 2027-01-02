package service

import (
	"context"

	"github.com/google/uuid"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type ProjectKMSKey struct {
	ID, Name   string
	IsExternal bool
}

type ProjectKMSKeys interface {
	CurrentKey(context.Context, string) (ProjectKMSKey, error)
	SwitchKey(context.Context, string, *string) (ProjectKMSKey, error)
}

type ProjectKMSBackups interface {
	ExportBackup(context.Context, string) (string, error)
	LoadBackup(context.Context, string, string) (ProjectKMSKey, error)
}

type EncryptionPlan interface {
	Plan(context.Context, uuid.UUID) *license.Plan
}

type EncryptionDeps struct {
	Keys    ProjectKMSKeys
	Backups ProjectKMSBackups
	Plan    EncryptionPlan
}

func (s *Service) GetKMSKey(ctx context.Context, actor *auth.Identity, projectID string) (ProjectKMSKey, error) {
	if _, err := s.projectAbility(ctx, actor, projectID); err != nil {
		return ProjectKMSKey{}, err
	}
	return s.deps.Encryption.Keys.CurrentKey(ctx, projectID)
}

func (s *Service) UpdateKMSKey(ctx context.Context, actor *auth.Identity, projectID string, externalID *string) (ProjectKMSKey, error) {
	if err := s.assertProjectAction(ctx, actor, projectID, "edit", "kms"); err != nil {
		return ProjectKMSKey{}, err
	}
	return s.deps.Encryption.Keys.SwitchKey(ctx, projectID, externalID)
}

func (s *Service) GetKMSBackup(ctx context.Context, actor *auth.Identity, projectID string) (string, error) {
	if err := s.assertBackupAccess(ctx, actor, projectID, "get"); err != nil {
		return "", err
	}
	return s.deps.Encryption.Backups.ExportBackup(ctx, projectID)
}

func (s *Service) LoadKMSBackup(ctx context.Context, actor *auth.Identity, projectID, backup string) (ProjectKMSKey, error) {
	if err := s.assertBackupAccess(ctx, actor, projectID, "load"); err != nil {
		return ProjectKMSKey{}, err
	}
	return s.deps.Encryption.Backups.LoadBackup(ctx, projectID, backup)
}

func (s *Service) assertBackupAccess(ctx context.Context, actor *auth.Identity, projectID, action string) error {
	if err := s.assertProjectAction(ctx, actor, projectID, "edit", "kms"); err != nil {
		return err
	}
	if !s.deps.Encryption.Plan.Plan(ctx, actor.OrgID).Has(license.FeatureExternalKms) {
		return errutil.BadRequest("Failed to %s KMS backup due to plan restriction. Upgrade to the enterprise plan.", action)
	}
	return nil
}

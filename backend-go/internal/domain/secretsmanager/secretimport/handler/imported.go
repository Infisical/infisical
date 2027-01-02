package handler

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/service"
	"github.com/infisical/api/internal/platform/auth"
)

type (
	importedReq struct {
		ProjectID   string `query:"projectId" validate:"required" doc:"The ID of the project to fetch the imported secrets of."`
		Environment string `query:"environment" validate:"required" doc:"The slug of the environment to fetch the imported secrets of."`
		Path        string `query:"path" default:"/" doc:"The path of the folder to fetch the imported secrets of."`
	}
	legacyImportedReq struct {
		WorkspaceID string `query:"workspaceId" validate:"required"`
		Environment string `query:"environment" validate:"required"`
		Path        string `query:"path" default:"/"`
	}
)

type EnvironmentInfo struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
	Slug string    `json:"slug"`
}

// RawSecret is secretRawSchema as fnSecretsV2FromImports fills it: the reminder fields and actor are absent.
type RawSecret struct {
	ID                    uuid.UUID  `json:"id"`
	LegacyID              uuid.UUID  `json:"_id"`
	Workspace             string     `json:"workspace"`
	Environment           string     `json:"environment"`
	Version               int        `json:"version"`
	Type                  string     `json:"type"`
	SecretKey             string     `json:"secretKey"`
	SecretValue           string     `json:"secretValue"`
	SecretComment         string     `json:"secretComment"`
	SkipMultilineEncoding *bool      `json:"skipMultilineEncoding"`
	CreatedAt             time.Time  `json:"createdAt"`
	UpdatedAt             time.Time  `json:"updatedAt"`
	IsRotatedSecret       bool       `json:"isRotatedSecret"`
	RotationID            *uuid.UUID `json:"rotationId"`
}

type ImportedGroup struct {
	SecretPath      string          `json:"secretPath"`
	Environment     string          `json:"environment"`
	EnvironmentInfo EnvironmentInfo `json:"environmentInfo"`
	FolderID        *uuid.UUID      `json:"folderId,omitempty"`
	Secrets         []RawSecret     `json:"secrets"`
}

type ImportedResponse struct {
	Secrets []ImportedGroup `json:"secrets"`
}

func (h *Handler) importedSecrets(ctx context.Context, projectID, environment, path string) (*ImportedResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	folders, err := h.svc.ImportedSecrets(ctx, actor, service.ImportedSecretsInput{
		ProjectID: projectID, Environment: environment, Path: trimmedPath(path),
	})
	if err != nil {
		return nil, err
	}
	out := make([]ImportedGroup, len(folders))
	for i, f := range folders {
		secrets := make([]RawSecret, len(f.Secrets))
		for j, s := range f.Secrets {
			secrets[j] = RawSecret{
				ID: s.ID, LegacyID: s.ID, Environment: s.Environment, Version: s.Version, Type: s.Type,
				SecretKey: s.Key, SecretValue: s.Value, SecretComment: s.Comment,
				SkipMultilineEncoding: s.SkipMultilineEncoding, CreatedAt: s.CreatedAt, UpdatedAt: s.UpdatedAt,
				IsRotatedSecret: s.RotationID != nil, RotationID: s.RotationID,
			}
		}
		out[i] = ImportedGroup{
			SecretPath: f.SecretPath, Environment: f.Environment.Slug,
			EnvironmentInfo: EnvironmentInfo{ID: f.Environment.ID, Name: f.Environment.Name, Slug: f.Environment.Slug},
			FolderID:        f.FolderID, Secrets: secrets,
		}
	}
	return &ImportedResponse{Secrets: out}, nil
}

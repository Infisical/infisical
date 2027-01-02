// Package store persists a PAM folder's legacy Slack notification configs (pam_folder_notification_configs).
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
)

type Store interface {
	// ListByFolder returns the folder's configs, oldest first.
	ListByFolder(ctx context.Context, folderID uuid.UUID) ([]models.NotificationConfig, error)
	DeleteByIDs(ctx context.Context, ids []uuid.UUID) error
}

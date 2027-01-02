package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/reminder/models"
)

type Due struct {
	Reminder  models.Reminder
	OrgID     string
	ProjectID string
}

type Store interface {
	Find(ctx context.Context, secretID string) (*models.Reminder, error)
	FindForUpdate(ctx context.Context, id string) (*models.Reminder, error)
	List(ctx context.Context, secretIDs []string) ([]models.Reminder, error)
	ListDue(ctx context.Context, from, to time.Time) ([]Due, error)
	Save(ctx context.Context, secretID string, schedule models.Reminder, keepMessage, keepRepeat bool) (string, bool, error)
	Advance(ctx context.Context, id string, next time.Time) error
	Delete(ctx context.Context, id string) error
	DeleteBySecret(ctx context.Context, secretID string) error
}

// Package store counts what an instance holds for the daily self-hosted telemetry report.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
)

type Store interface {
	InstanceStats(ctx context.Context) (*models.InstanceStats, error)
}

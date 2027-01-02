package service

import (
	"context"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
)

type EndReason string

const (
	EndCompleted EndReason = "completed"
	EndExpired   EndReason = "expired"
)

// Telemetry reports session lifecycle product analytics. Reporting is best effort: an
// implementation logs its own failures and never fails the caller.
type Telemetry interface {
	SessionEnded(ctx context.Context, session *models.Session, reason EndReason)
}

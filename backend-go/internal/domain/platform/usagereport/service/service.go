// Package service generates the usage report of an offline instance.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/usagereport/models"
	"github.com/infisical/api/internal/domain/platform/usagereport/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// License says whether this instance runs on an offline license and which one.
type License interface {
	HasOfflineLicenseKey() bool
	LicenseID() string
}

type Deps struct {
	Store   store.Store
	License License
	Now     func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: *deps}
}

// Generate counts the instance's usage and signs it. Only a super admin may, and only on an
// instance with an offline license: every other instance reports usage to the License Server.
func (s *Service) Generate(ctx context.Context, actor *auth.Identity) (models.Report, error) {
	if !actor.IsSuperAdmin {
		return models.Report{}, errutil.Forbidden("Requires elevated super admin privileges")
	}
	if !s.deps.License.HasOfflineLicenseKey() {
		return models.Report{}, errutil.BadRequest(
			"Offline usage reports are not enabled. Usage reports are only available for self-hosted offline instances")
	}
	usage, err := s.deps.Store.Usage(ctx)
	if err != nil {
		return models.Report{}, err
	}
	return models.NewReport(usage, s.deps.License.LicenseID(), s.deps.Now()), nil
}

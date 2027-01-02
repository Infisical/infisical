// Package auditwire builds the audit log recorder from the server's infrastructure. It exists so
// the composition root and the blackbox test servers build it the same way.
package auditwire

import (
	"context"
	"log/slog"

	"github.com/redis/go-redis/v9"

	settingsservice "github.com/infisical/api/internal/domain/platform/auditlogsettings/service"
	settingsstore "github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
	"github.com/infisical/api/internal/ee/services/license"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

type Infra struct {
	DB       pg.DB
	Redis    redis.UniversalClient
	KeyStore keystore.KeyStore
	Queue    *queue.Service
	License  *license.Service
	Config   *config.Config
}

// PlanRetention reads the audit log retention from the organization's plan.
type PlanRetention struct{ License *license.Service }

func (p PlanRetention) AuditLogsRetentionDays(ctx context.Context, orgID string) (*int, error) {
	plan, err := p.License.GetPlan(ctx, orgID)
	if err != nil {
		return nil, err
	}
	days := int(plan.AuditLogsRetentionDays)
	return &days, nil
}

// NewRecording builds what recording reads its configuration from.
func NewRecording(logger *slog.Logger, infra *Infra) *settingsservice.Recording {
	return settingsservice.NewRecording(logger, &settingsservice.RecordingDeps{
		Store: settingsstore.NewPostgres(pgtx.PoolConn(infra.DB)),
		Cache: infra.KeyStore,
		Plan:  PlanRetention{License: infra.License},
	})
}

// NewService builds the recorder every domain writes audit logs through.
func NewService(ctx context.Context, logger *slog.Logger, infra *Infra) *auditlog.Service {
	return auditlog.NewService(ctx, logger, &auditlog.Deps{
		Buffer:             auditlog.NewBuffer(logger, infra.Redis),
		Source:             NewRecording(logger, infra),
		KeyStore:           infra.KeyStore,
		Queue:              infra.Queue,
		GenerationDisabled: infra.Config.DisableAuditLogGeneration,
		// ClickHouse orders and deduplicates on the id, so its ids must sort by time.
		TimeOrderedIDs: infra.Config.ClickhouseAuditLogEnabled && infra.Config.ClickhouseURL != "",
	})
}

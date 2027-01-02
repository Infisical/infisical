package server

import (
	"context"
	"errors"

	"github.com/google/uuid"

	serveradminservice "github.com/infisical/api/internal/domain/platform/serveradmin/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/queue"
)

const serverAdminCacheServiceName = "platform/serveradmin/cache"

var taskInvalidateCache = queue.NewTask[serveradminservice.InvalidateCacheJob]("invalidate-cache:invalidate-cache")

func init() {
	RegisterDomain(Domain{
		Name: serverAdminCacheServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := serveradminservice.NewCacheInvalidation(ctx, w.Logger, &serveradminservice.CacheDeps{
				KeyStore: w.Infra.KeyStore,
				Queue:    invalidateCacheQueue{w.Infra.Queue},
			})
			Provide(w, serverAdminCacheServiceName, svc)
			queue.RegisterHandler(w.Infra.Queue, taskInvalidateCache, svc.HandleInvalidate)
			return nil
		},
	})
}

type invalidateCacheQueue struct{ queue *queue.Service }

// The task ID plays the BullMQ jobId: a cache type with a pending invalidation is not queued again.
func (q invalidateCacheQueue) EnqueueInvalidateCache(ctx context.Context, job serveradminservice.InvalidateCacheJob) error {
	err := queue.Enqueue(ctx, q.queue, taskInvalidateCache, job,
		queue.WithTaskID("invalidate-cache-"+string(job.Data.Type)), queue.WithMaxRetry(0))
	if errors.Is(err, queue.ErrTaskIDConflict) {
		return nil
	}
	return err
}

type serverAdminTelemetry struct{ w *Wiring }

func (t serverAdminTelemetry) InvalidateCache(ctx context.Context, actor *auth.Identity) {
	orgID := ""
	if actor.OrgID != uuid.Nil {
		orgID = actor.OrgID.String()
	}
	properties := map[string]any{}
	if info := auth.HTTPInfoFromContext(ctx); info != nil {
		properties["ipAddress"] = info.IPAddress
		properties["userAgent"] = info.UserAgent
		properties["userAgentType"] = info.UserAgentType
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventInvalidateCache, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: orgID, OrganizationName: actor.OrgName, Properties: properties,
	})
}

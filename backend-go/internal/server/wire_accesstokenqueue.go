package server

import (
	"context"
	"errors"
	"time"

	tokenqueueservice "github.com/infisical/api/internal/domain/platform/accesstokenqueue/service"
	tokenqueuestore "github.com/infisical/api/internal/domain/platform/accesstokenqueue/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

var taskServiceTokenStatusUpdate = queue.NewTask[tokenqueueservice.StatusUpdateJob]("access-token-status-update:service-token-status-update")

func init() {
	RegisterDomain(Domain{
		Name: "platform/accesstokenqueue",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := tokenqueueservice.New(ctx, w.Logger, &tokenqueueservice.Deps{
				Store:    tokenqueuestore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				KeyStore: w.Infra.KeyStore,
				Queue:    serviceTokenStatusQueue{w.Infra.Queue},
			})
			Provide(w, "platform/accesstokenqueue", svc)
			queue.RegisterHandler(w.Infra.Queue, taskServiceTokenStatusUpdate, svc.HandleStatusUpdate)
			w.Services.Platform.ApiAuthenticator.SetServiceTokenUsageRecorder(svc)
			return nil
		},
	})
}

type serviceTokenStatusQueue struct{ queue *queue.Service }

// The task ID plays the BullMQ jobId: a token with a pending flush is not queued again.
func (q serviceTokenStatusQueue) EnqueueStatusUpdate(ctx context.Context, job tokenqueueservice.StatusUpdateJob, delay time.Duration) error {
	err := queue.Enqueue(ctx, q.queue, taskServiceTokenStatusUpdate, job,
		queue.WithProcessIn(delay), queue.WithTaskID("service-token-status_"+job.ServiceTokenID), queue.WithMaxRetry(0))
	if errors.Is(err, queue.ErrTaskIDConflict) {
		return nil
	}
	return err
}

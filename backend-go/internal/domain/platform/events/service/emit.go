package service

import (
	"context"
	"errors"
	"fmt"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Emit writes the events on their own. Use EmitIn to commit them with a write.
func (s *Service) Emit(ctx context.Context, events []models.Input) error {
	deliveries, err := s.buildDeliveries(ctx, events)
	if err != nil || len(deliveries) == 0 {
		return err
	}
	return s.deps.Store.Insert(ctx, deliveries)
}

// EmitIn joins the caller's transaction, so the events commit or roll back
// with it. It is one insert: no lock, no network call. A failed insert is
// returned as is; the caller's transaction is poisoned either way.
func (s *Service) EmitIn(ctx context.Context, tx *pgtx.Tx, events []models.Input) error {
	deliveries, err := s.buildDeliveries(ctx, events)
	if err != nil || len(deliveries) == 0 {
		return err
	}
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		return st.Outbox.Insert(ctx, deliveries)
	})
}

// buildDeliveries validates every event and addresses it to each subscribing
// consumer. It runs before any database access, and one refused event refuses
// them all.
func (s *Service) buildDeliveries(ctx context.Context, events []models.Input) ([]store.Delivery, error) {
	var deliveries []store.Delivery
	for _, input := range events {
		event, err := models.NewEvent(input, s.deps.Now())
		if err != nil {
			var rejected *models.RejectedError
			if !errors.As(err, &rejected) {
				return nil, err
			}
			return nil, s.reject(ctx, rejected, "")
		}
		for _, consumer := range s.subscribersOf(event.Type()) {
			if err := consumer.ValidateData(event.Type(), event.Data()); err != nil {
				return nil, s.reject(ctx, &models.RejectedError{
					Reason: models.RejectionDataRejected, EventType: event.Type(), Detail: err.Error(),
				}, consumer.Name())
			}
			deliveries = append(deliveries, store.Delivery{Consumer: consumer.Name(), Event: event})
		}
	}
	return deliveries, nil
}

// reject turns a malformed event into the caller's failure. That is on
// purpose: a write that commits without its event is a change consumers never
// hear about. It is a bug at the emit site, so the client gets a 500 and the
// detail goes to the log and the rejected counter.
func (s *Service) reject(ctx context.Context, rejected *models.RejectedError, consumer string) error {
	consumerLabel := ""
	if consumer != "" {
		consumerLabel = fmt.Sprintf(" [consumer=%s]", consumer)
	}
	s.logger.ErrorContext(ctx, fmt.Sprintf("event-outbox: rejected event [type=%s] [reason=%s]%s: %s",
		rejected.EventType, rejected.Reason, consumerLabel, rejected.Detail))
	s.deps.Metrics.RecordRejected(rejected.EventType, rejected.Reason, consumer)
	return errutil.InternalServer("Infisical could not record an event for this change, so the change was not saved. Contact support and include the request ID.").
		WithErr(rejected)
}

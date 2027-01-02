// Package service records the onboarding milestones a user has passed.
package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/useraction/models"
	"github.com/infisical/api/internal/domain/platform/useraction/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct {
	Actions store.Store
}

type Deps struct {
	Store store.Store
	Tx    pgtx.Runner[Stores]
}

type Service struct {
	deps *Deps
}

func New(deps *Deps) *Service { return &Service{deps: deps} }

// RecordAction is idempotent: recording an action twice returns the first record.
func (s *Service) RecordAction(ctx context.Context, userID, action string) (*models.UserAction, error) {
	if err := models.ValidateAction(action); err != nil {
		return nil, err
	}
	var recorded *models.UserAction
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, stores Stores, _ *pgtx.Tx) error {
		existing, err := stores.Actions.Find(ctx, userID, action)
		if err != nil {
			return err
		}
		if existing != nil {
			recorded = existing
			return nil
		}
		recorded, err = stores.Actions.Insert(ctx, userID, action)
		return err
	})
	return recorded, err
}

// FindAction returns nil when the user has not passed the action.
func (s *Service) FindAction(ctx context.Context, userID, action string) (*models.UserAction, error) {
	return s.deps.Store.Find(ctx, userID, action)
}

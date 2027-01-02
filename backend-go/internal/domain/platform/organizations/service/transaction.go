package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Transaction struct {
	runner pgtx.Runner[store.Store]
}

func (s *Service) Within(tx *pgtx.Tx) *Transaction {
	return &Transaction{runner: s.deps.Tx.Within(tx)}
}

// LockAndCountBillableOrgActors counts the root tree, or the whole instance when orgID is nil.
func (t *Transaction) LockAndCountBillableOrgActors(ctx context.Context, orgID *uuid.UUID) (*models.BillableActors, error) {
	var counts *models.BillableActors
	err := t.runner.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		rootID := orgID
		if orgID != nil {
			var err error
			rootID, err = st.FindRootOrgID(ctx, *orgID)
			if err != nil || rootID == nil {
				return err
			}
		}
		if err := st.LockBillableActorCount(ctx, rootID); err != nil {
			return err
		}
		result, err := st.CountBillableOrgActors(ctx, rootID)
		if err != nil {
			return err
		}
		counts = &result
		return nil
	})
	return counts, err
}

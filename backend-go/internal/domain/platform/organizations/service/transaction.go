package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Transaction struct {
	runner      pgtx.Runner[store.Store]
	provisioner OrganizationProvisioner
}

func (s *Service) Within(tx *pgtx.Tx) *Transaction {
	return &Transaction{runner: s.deps.Tx.Within(tx), provisioner: s.deps.Provisioner}
}

// CreateOrganization creates a root organization administered by creatorID in the caller's
// transaction; seat usage is synced once that transaction commits.
func (t *Transaction) CreateOrganization(ctx context.Context, creatorID uuid.UUID, name string) (*models.Created, error) {
	org, err := models.NewRootOrganization(name, creatorID, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	var view *models.View
	err = t.runner.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		var err error
		if view, err = st.Create(ctx, org); err != nil {
			return err
		}
		if err := t.provisioner.Provision(ctx, tx, org.ID(), creatorID); err != nil {
			return err
		}
		tx.AfterCommit(func(ctx context.Context) { t.provisioner.OrganizationCreated(ctx, org.ID()) })
		return nil
	})
	if err != nil {
		return nil, err
	}
	rec := org.Record()
	return &models.Created{View: *view, CreatedByUserID: rec.CreatedByUserID, OrgWideSecretValueTrackingEnabled: rec.OrgWideSecretValueTrackingEnabled}, nil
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

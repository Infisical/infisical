package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Registration creates accounts for callers that set up more than the account in one transaction,
// such as the instance's first admin signing up.
type Registration struct {
	store store.Store
	tx    pgtx.Runner[store.Store]
}

func NewRegistration(st store.Store, tx pgtx.Runner[store.Store]) *Registration {
	return &Registration{store: st, tx: tx}
}

func (r *Registration) FindByUsername(ctx context.Context, username string) (*models.User, error) {
	return r.store.FindByUsername(ctx, username)
}

// ListByEmail matches the address exactly, ghost accounts included.
func (r *Registration) ListByEmail(ctx context.Context, email string) ([]*models.User, error) {
	return r.store.ListByEmail(ctx, email, pgtx.Replica)
}

// CreateAccountWithPasswordKeys also stores the password hash as the account's key material, as
// bootstrapping an instance does.
func (r *Registration) CreateAccountWithPasswordKeys(ctx context.Context, tx *pgtx.Tx, user *models.User) (*models.User, error) {
	var created *models.User
	err := r.tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		var err error
		if created, err = st.Create(ctx, user); err != nil {
			return err
		}
		return st.CreatePasswordKeys(ctx, created)
	})
	return created, err
}

// CreateAccount inserts the account in the caller's transaction.
func (r *Registration) CreateAccount(ctx context.Context, tx *pgtx.Tx, user *models.User) (*models.User, error) {
	var created *models.User
	err := r.tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		var err error
		created, err = st.Create(ctx, user)
		return err
	})
	return created, err
}

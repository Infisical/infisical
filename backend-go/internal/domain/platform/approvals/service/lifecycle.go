package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	expireBatchSize  = 500
	expireMaxBatches = 20
)

// ExpireOverdueRequests expires pending requests past their expiry and returns how many. Each batch commits on its
// own, so one run stops after expireMaxBatches and leaves the rest for the next.
func (s *Service) ExpireOverdueRequests(ctx context.Context) (int, error) {
	total := 0
	for range expireMaxBatches {
		count := 0
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
			expired, err := st.Requests.CloseOverdue(ctx, s.deps.Now(), expireBatchSize)
			if err != nil {
				return err
			}
			count = len(expired)
			for _, request := range expired {
				// A request of a type this server does not serve still expires; there is no product to tell.
				t, typeErr := s.types.get(request.Type())
				if typeErr != nil {
					continue
				}
				if err := emitRequestEvent(ctx, tx, t, RequestExpired, request); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return total, err
		}
		total += count
		if count < expireBatchSize {
			break
		}
	}
	return total, nil
}

// ExpireOverdueGrants marks active grants past their expiry as expired.
func (s *Service) ExpireOverdueGrants(ctx context.Context) error {
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		_, err := st.Grants.ExpireOverdue(ctx, s.deps.Now())
		return err
	})
}

// CloseDeletedPrivilegeGrants revokes the active grants behind deleted additional privileges, in the transaction that
// deletes them: the privilege's grantId only nulls itself on delete, so the grant would stay active with nothing behind it.
func (s *Service) CloseDeletedPrivilegeGrants(ctx context.Context, tx *pgtx.Tx, grantIDs []uuid.UUID) error {
	if len(grantIDs) == 0 {
		return nil
	}
	ids := make([]string, len(grantIDs))
	for i, id := range grantIDs {
		ids[i] = id.String()
	}
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		_, err := st.Grants.RevokeActiveByIDs(ctx, ids, s.deps.Now())
		return err
	})
}

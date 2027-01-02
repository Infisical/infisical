package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/errutil"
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
			return s.emitClosed(ctx, tx, RequestExpired, expired)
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

// ReapScope deletes the scope's policy and cancels its pending requests, in the transaction deleting the scope.
func (s *Service) ReapScope(ctx context.Context, tx *pgtx.Tx, policyType, scopeType, scopeID string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		policy, err := st.Policies.FindOneInScope(ctx, policyType, &scopeType, &scopeID)
		if err != nil {
			return err
		}
		if policy != nil {
			if err := st.Policies.DeleteByID(ctx, policy.ID()); err != nil {
				return err
			}
		}
		canceled, err := st.Requests.ClosePendingInScope(ctx, policyType, scopeType, scopeID, models.ClosureCancelled)
		if err != nil {
			return err
		}
		return s.emitClosed(ctx, tx, RequestCancelled, canceled)
	})
}

// PurgeScope deletes the scope's policies and requests outright, of one type when policyType is set, for a resource
// deleted with its history. Grants stay, with no request.
func (s *Service) PurgeScope(ctx context.Context, tx *pgtx.Tx, policyType *string, scopeType, scopeID string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		if err := st.Requests.DeleteInScope(ctx, policyType, scopeType, scopeID); err != nil {
			return err
		}
		return st.Policies.DeleteInScope(ctx, policyType, scopeType, scopeID)
	})
}

// RemoveApprover drops a user or group from the steps of a project's policies. Pending requests keep the approvers
// they were raised with.
func (s *Service) RemoveApprover(ctx context.Context, tx *pgtx.Tx, filter store.ApproverSubjectFilter) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		return st.Policies.RemoveStepApprover(ctx, filter)
	})
}

// RemoveBypasser drops a user or group from the bypassers of a project's policies.
func (s *Service) RemoveBypasser(ctx context.Context, tx *pgtx.Tx, filter store.ApproverSubjectFilter) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		return st.Policies.RemoveBypasser(ctx, filter)
	})
}

// RemoveUserApprovers drops users from the steps of the projects' policies in users.ScopeTypes.
func (s *Service) RemoveUserApprovers(ctx context.Context, tx *pgtx.Tx, users store.UsersInScopeTypes, projectIDs []string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		return st.Policies.RemoveUserStepApprovers(ctx, users, projectIDs)
	})
}

// RemoveUsersFromPoliciesInOrgs drops users as approvers and bypassers from the orgs' policies in users.ScopeTypes.
func (s *Service) RemoveUsersFromPoliciesInOrgs(ctx context.Context, tx *pgtx.Tx, users store.UsersInScopeTypes, orgIDs []string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		return st.Policies.RemoveUsersInOrgs(ctx, users, orgIDs)
	})
}

// ReapSubjectInput names the subject a product deleted: requests and grants of the project whose inputs match.
type ReapSubjectInput struct {
	ProjectID string
	Inputs    json.RawMessage
	ActorID   string
	Reason    string
}

// ReapSubject cancels the pending requests and revokes the active grants for a subject the product deleted, in its
// transaction, and asks the product to end the access the revoked grants gave.
func (s *Service) ReapSubject(ctx context.Context, tx *pgtx.Tx, policyType string, in ReapSubjectInput) error {
	t, err := s.types.get(policyType)
	if err != nil {
		return err
	}
	matches := func(payload json.RawMessage) bool { return t.MatchesGrant != nil && t.MatchesGrant(payload, in.Inputs) }
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		pending := models.RequestStatusPending
		requests, err := st.Requests.List(ctx, store.RequestFilter{Type: policyType, ProjectID: in.ProjectID, Status: &pending})
		if err != nil {
			return err
		}
		var staleIDs []string
		for _, request := range requests {
			if matches(request.Payload()) {
				staleIDs = append(staleIDs, request.ID())
			}
		}
		if len(staleIDs) > 0 {
			canceled, err := st.Requests.ClosePendingByIDs(ctx, staleIDs, models.ClosureCancelled)
			if err != nil {
				return err
			}
			if err := s.emitClosed(ctx, tx, RequestCancelled, canceled); err != nil {
				return err
			}
		}
		active := models.GrantStatusActive
		grants, err := st.Grants.List(ctx, store.GrantFilter{Type: policyType, ProjectID: in.ProjectID, Status: &active})
		if err != nil {
			return err
		}
		var revoked []*models.Grant
		for _, grant := range grants {
			if !matches(grant.Attributes()) {
				continue
			}
			saved, err := s.revokeStillActive(ctx, &st, grant, &in.ActorID, &in.Reason)
			if err != nil {
				return err
			}
			if saved != nil {
				revoked = append(revoked, saved)
			}
		}
		return revokeAccess(ctx, tx, t, in.ActorID, revoked)
	})
}

// revokeStillActive revokes a grant unless another writer closed it since it was read (expired, revoked): that grant
// has nothing left to revoke, so it returns nil rather than failing the caller.
func (s *Service) revokeStillActive(ctx context.Context, st *store.Stores, grant *models.Grant, by, reason *string) (*models.Grant, error) {
	if err := grant.Revoke(by, reason, s.deps.Now()); err != nil {
		return nil, err
	}
	saved, err := st.Grants.Save(ctx, grant)
	var conflict *errutil.Error
	if errors.As(err, &conflict) && conflict.Status == http.StatusConflict {
		return nil, nil
	}
	return saved, err
}

// ClosePendingRequest cancels or expires a request in the caller's transaction; false when it was no longer pending.
func (s *Service) ClosePendingRequest(ctx context.Context, tx *pgtx.Tx, requestID string, closure models.RequestClosure) (bool, error) {
	closed := false
	err := s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		request, err := st.Requests.FindByIDForUpdate(ctx, requestID)
		if err != nil || request == nil || !request.IsPending() {
			return err
		}
		closed = true
		return s.closePendingRequest(ctx, &st, tx, requestID, closure)
	})
	return closed, err
}

// LockRequest locks the request row for the caller's transaction; lock it before any other row for the request.
func (s *Service) LockRequest(ctx context.Context, tx *pgtx.Tx, requestID string) (*models.Request, error) {
	var locked *models.Request
	err := s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) (err error) {
		locked, err = st.Requests.FindByIDForUpdate(ctx, requestID)
		return err
	})
	return locked, err
}

// ExpireRequestIfOverdue expires the request when it is still pending past its expiry.
func (s *Service) ExpireRequestIfOverdue(ctx context.Context, requestID string) error {
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		request, err := st.Requests.FindByIDForUpdate(ctx, requestID)
		if err != nil || request == nil || !request.IsPending() || !request.IsExpired(s.deps.Now()) {
			return err
		}
		return s.closePendingRequest(ctx, &st, tx, requestID, models.ClosureExpired)
	})
}

// CancelPendingRequest cancels the request; nil when it is gone or no longer pending. The caller authorizes it.
func (s *Service) CancelPendingRequest(ctx context.Context, requestID string) (*models.Request, error) {
	var canceled *models.Request
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		request, err := st.Requests.FindByIDForUpdate(ctx, requestID)
		if err != nil || request == nil || !request.IsPending() {
			return err
		}
		if err := s.closePendingRequest(ctx, &st, tx, requestID, models.ClosureCancelled); err != nil {
			return err
		}
		canceled, err = st.Requests.FindByIDPrimary(ctx, requestID)
		return err
	})
	return canceled, err
}

// emitClosed tells each closed request's product; a request of a type this server does not serve has no product to tell.
func (s *Service) emitClosed(ctx context.Context, tx *pgtx.Tx, event RequestEvent, requests []*models.Request) error {
	for _, request := range requests {
		t, err := s.types.get(request.Type())
		if err != nil {
			continue
		}
		if err := emitRequestEvent(ctx, tx, t, event, request); err != nil {
			return err
		}
	}
	return nil
}

// DeletePolicyInTx deletes a policy in the caller's transaction: its pending requests are canceled, its open ones
// closed and its active grants revoked. The caller ends the access the returned grants gave.
func (s *Service) DeletePolicyInTx(ctx context.Context, tx *pgtx.Tx, policyID string, revokedByUserID *string) ([]*models.Grant, error) {
	var revoked []*models.Grant
	err := s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		canceled, err := st.Requests.ClosePendingByPolicy(ctx, policyID, models.ClosureCancelled)
		if err != nil {
			return err
		}
		if err := s.emitClosed(ctx, tx, RequestCancelled, canceled); err != nil {
			return err
		}
		if err := st.Requests.CloseOpenByPolicy(ctx, policyID); err != nil {
			return err
		}
		active, err := st.Grants.ListActiveByPolicy(ctx, policyID)
		if err != nil {
			return err
		}
		for _, grant := range active {
			saved, err := s.revokeStillActive(ctx, &st, grant, revokedByUserID, nil)
			if err != nil {
				return err
			}
			if saved != nil {
				revoked = append(revoked, saved)
			}
		}
		return st.Policies.DeleteByID(ctx, policyID)
	})
	return revoked, err
}

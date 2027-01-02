package service

import (
	"context"
	"encoding/json"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const grantSubject = "approval-request-grants"

func (s *Service) assertCanReadGrants(ctx context.Context, actor *auth.Identity, t *Type, target ScopeTarget) error {
	if scope := t.scope(target.ScopeType); scope != nil && target.ScopeID != nil {
		if scope.CanReadGrants == nil {
			return errutil.NotImplemented("Approval grant scope permissions are not available yet")
		}
		return assertAllowed(scope.CanReadGrants(ctx, actor, target.ProjectID, *target.ScopeID))
	}
	if !t.ProjectWide {
		return errutil.Forbidden(insufficientPrivileges)
	}
	return assertAllowed(s.canProject(ctx, actor, target.ProjectID, "read", grantSubject))
}

func (s *Service) ListGrants(ctx context.Context, actor *auth.Identity, policyType string, in ScopeInput) ([]models.GrantRecord, string, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, "", err
	}
	target, err := s.resolveScope(ctx, t, in.Scope, in.ScopeID, actor.OrgID.String())
	if err != nil {
		return nil, "", err
	}
	if err := s.assertCanReadGrants(ctx, actor, t, target); err != nil {
		return nil, "", err
	}
	filter := store.ScopeFilter{Type: target.ScopeType, ID: target.ScopeID}
	grants, err := s.deps.Stores.Grants.List(ctx, store.GrantFilter{Type: policyType, ProjectID: target.ProjectID, Scope: &filter})
	if err != nil {
		return nil, "", err
	}
	records := make([]models.GrantRecord, 0, len(grants))
	now := s.deps.Now()
	for _, grant := range grants {
		record := grant.Record()
		record.Status = grant.EffectiveStatus(now)
		records = append(records, record)
	}
	return records, target.ProjectID, nil
}

func (s *Service) grantRequest(ctx context.Context, grant *models.Grant) (*models.Request, ScopeTarget, error) {
	target := ScopeTarget{ProjectID: grant.ProjectID()}
	if grant.RequestID() == nil {
		return nil, target, nil
	}
	request, err := s.deps.Stores.Requests.FindByID(ctx, *grant.RequestID())
	if err != nil || request == nil {
		return request, target, err
	}
	target.ScopeType, target.ScopeID = request.ScopeType(), request.ScopeID()
	return request, target, nil
}

func (s *Service) GetGrant(ctx context.Context, actor *auth.Identity, _, grantID string) (models.GrantRecord, error) {
	grant, err := s.deps.Stores.Grants.FindByID(ctx, grantID)
	if err != nil {
		return models.GrantRecord{}, err
	}
	if grant == nil {
		return models.GrantRecord{}, errutil.NotFound("Grant not found")
	}
	_, target, err := s.grantRequest(ctx, grant)
	if err != nil {
		return models.GrantRecord{}, err
	}
	t, err := s.types.get(grant.Type())
	if err != nil {
		return models.GrantRecord{}, err
	}
	if err := s.assertCanReadGrants(ctx, actor, t, target); err != nil {
		return models.GrantRecord{}, err
	}
	record := grant.Record()
	record.Status = grant.EffectiveStatus(s.deps.Now())
	return record, nil
}

func (s *Service) assertCanRevokeGrant(ctx context.Context, actor *auth.Identity, t *Type, target ScopeTarget, grant *models.Grant, request *models.Request) error {
	if t.AssertCanRevoke != nil {
		return t.AssertCanRevoke(ctx, actor, grant, request)
	}
	allowed, err := s.canProject(ctx, actor, target.ProjectID, "revoke", grantSubject)
	if err != nil || allowed {
		return err
	}
	if scope := t.scope(target.ScopeType); scope != nil && target.ScopeID != nil && scope.AssertCanRevokeGrants != nil {
		return scope.AssertCanRevokeGrants(ctx, actor, target.ProjectID, *target.ScopeID)
	}
	return errutil.Forbidden(insufficientPrivileges)
}

func (s *Service) RevokeGrant(ctx context.Context, actor *auth.Identity, policyType, grantID string, reason *string) (*models.Grant, *models.Request, error) {
	grant, err := s.deps.Stores.Grants.FindByIDPrimary(ctx, grantID)
	if err != nil {
		return nil, nil, err
	}
	if grant == nil {
		return nil, nil, errutil.NotFound("Grant not found")
	}
	if !grant.IsOfType(policyType) {
		return nil, nil, errutil.BadRequest("Grant type mismatch: expected %s, got %s", policyType, grant.Type())
	}
	request, target, err := s.grantRequest(ctx, grant)
	if err != nil {
		return nil, nil, err
	}
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, nil, err
	}
	if t.RevokeMessage != "" {
		return nil, nil, errutil.BadRequest("%s", t.RevokeMessage)
	}
	if err := s.assertCanRevokeGrant(ctx, actor, t, target, grant, request); err != nil {
		return nil, nil, err
	}
	if grant.Status() != models.GrantStatusActive {
		return nil, nil, errutil.BadRequest("Grant is not active")
	}
	actorID := actor.ActorID.String()
	var revoked *models.Grant
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		locked, err := st.Grants.FindByIDForUpdate(ctx, grantID)
		if err != nil {
			return err
		}
		if locked == nil || locked.Status() != models.GrantStatusActive {
			return errutil.Conflict("Grant is not active")
		}
		if err := locked.Revoke(&actorID, reason, s.deps.Now()); err != nil {
			return err
		}
		revoked, err = st.Grants.Save(ctx, locked)
		if err != nil {
			return err
		}
		return revokeAccess(ctx, tx, t, actorID, []*models.Grant{revoked})
	})
	if err != nil {
		return nil, nil, err
	}
	return revoked, request, nil
}

func revokeAccess(ctx context.Context, tx *pgtx.Tx, t *Type, actorID string, grants []*models.Grant) error {
	if t.RevokeGrantsInTx == nil || len(grants) == 0 {
		return nil
	}
	return t.RevokeGrantsInTx(ctx, tx, actorID, grants)
}

func (s *Service) WithdrawRequest(ctx context.Context, actor *auth.Identity, policyType, requestID string, revokedByUserID *string) (*models.Request, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	var withdrawn *models.Request
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		locked, err := st.Requests.FindByIDForUpdate(ctx, requestID)
		if err != nil {
			return err
		}
		if locked == nil || !locked.IsOfType(policyType) {
			return errutil.NotFound("Request not found")
		}
		grants, err := st.Grants.ListByRequestIDs(ctx, []string{requestID})
		if err != nil {
			return err
		}
		active := make([]*models.Grant, 0, len(grants))
		for _, grant := range grants {
			if grant.Status() != models.GrantStatusActive {
				continue
			}
			lockedGrant, err := st.Grants.FindByIDForUpdate(ctx, grant.ID())
			if err != nil {
				return err
			}
			if lockedGrant != nil && lockedGrant.Status() == models.GrantStatusActive {
				active = append(active, lockedGrant)
			}
		}
		if t.AssertCanWithdraw != nil {
			if err := t.AssertCanWithdraw(locked, active, now); err != nil {
				return err
			}
		}
		revoked := make([]*models.Grant, 0, len(active))
		for _, grant := range active {
			if err := grant.Revoke(revokedByUserID, nil, now); err != nil {
				return err
			}
			saved, err := st.Grants.Save(ctx, grant)
			if err != nil {
				return err
			}
			revoked = append(revoked, saved)
		}
		wasPending := locked.IsPending()
		if err := locked.Withdraw(); err != nil {
			return err
		}
		withdrawn, err = st.Requests.Save(ctx, locked)
		if err != nil {
			return err
		}
		if wasPending {
			if err := emitRequestEvent(ctx, tx, t, RequestCancelled, withdrawn); err != nil {
				return err
			}
		}
		return revokeAccess(ctx, tx, t, actor.ActorID.String(), revoked)
	})
	if err != nil {
		return nil, err
	}
	return withdrawn, nil
}

func (s *Service) HasActiveGrant(ctx context.Context, actor *auth.Identity, policyType, projectID string, inputs json.RawMessage) (bool, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return false, err
	}
	return s.hasActiveGrant(ctx, actor, t, projectID, inputs)
}

func (s *Service) hasActiveGrant(ctx context.Context, actor *auth.Identity, t *Type, projectID string, inputs json.RawMessage) (bool, error) {
	if t.PrepareGrant == nil && t.MatchesGrant == nil {
		return false, nil
	}
	if t.MatchesGrant == nil {
		return false, errutil.NotImplemented("Grant matching is not available for %s yet", t.Name)
	}
	active := models.GrantStatusActive
	grants, err := s.deps.Stores.Grants.List(ctx, store.GrantFilter{
		Type: t.Name, ProjectID: projectID, Status: &active,
		Grantee: &store.RequesterFilter{ID: actor.ActorID.String(), IsMachineIdentity: actor.Actor == auth.ActorTypeIdentity},
	})
	if err != nil {
		return false, err
	}
	now := s.deps.Now()
	for _, grant := range grants {
		if grant.IsActive(now) && t.MatchesGrant(grant.Attributes(), inputs) &&
			(t.GrantHasStarted == nil || t.GrantHasStarted(grant.Attributes(), now)) {
			return true, nil
		}
	}
	return false, nil
}

// ConsumeGrant expires an active grant in the transaction that used it.
func (s *Service) ConsumeGrant(ctx context.Context, tx *pgtx.Tx, grantID string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		grant, err := st.Grants.FindByIDForUpdate(ctx, grantID)
		if err != nil || grant == nil || grant.Status() != models.GrantStatusActive {
			return err
		}
		if err := grant.Expire(); err != nil {
			return err
		}
		_, err = st.Grants.Save(ctx, grant)
		return err
	})
}

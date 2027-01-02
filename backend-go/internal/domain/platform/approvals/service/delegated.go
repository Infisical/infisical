package service

import (
	"context"
	"crypto/subtle"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	// DelegatedCallbackTokenPrefix starts every callback token Infisical issues.
	DelegatedCallbackTokenPrefix = "inf_ext_"
	// DelegatedCallbackTokenMaxLength bounds the token header a callback may send.
	DelegatedCallbackTokenMaxLength = 256

	delegatedCallbackMaxAttempts = 5
	// Longer than the outbox keeps retrying one read-back, which ends about an hour after its first attempt.
	delegatedDecisionReadClaimTTL = 70 * time.Minute
	delegatedCancelAttempts       = 3

	delegatedCallbackRejectedMessage = "Callback rejected."
	// DelegatedDispatchRequestedEvent is the outbox event that hands a request to the external system.
	DelegatedDispatchRequestedEvent = "delegated-approval.request.dispatch-requested"
)

var (
	delegatedCallbackAttemptsExhaustedReason = fmt.Sprintf("The delegated approval system asked Infisical to check for its decision more than %d times, so Infisical no longer accepts a decision for this request. Create the request again.", delegatedCallbackMaxAttempts)

	// Namespaces the callback event ids, so they cannot collide with ids derived the same way elsewhere. Pods of the
	// previous release derive the same ids, so it never changes.
	delegatedCallbackEventIDNamespace = uuid.MustParse("6583d64a-24ad-474f-8de8-48cbd24dd1f3")
)

// DelegatedOption is one external system an approval policy can hand its requests to.
type DelegatedOption struct {
	Name       string
	Type       models.DelegatedPolicyType
	Connection string
}

// DelegatedApprovalOptions lists the external systems, sorted by name.
func (s *Service) DelegatedApprovalOptions() []DelegatedOption {
	options := make([]DelegatedOption, 0, len(models.DelegatedPolicyTypes))
	for _, t := range models.DelegatedPolicyTypes {
		options = append(options, DelegatedOption{Name: t.Name(), Type: t, Connection: t.ConnectionApp()})
	}
	slices.SortFunc(options, func(a, b DelegatedOption) int { return strings.Compare(a.Name, b.Name) })
	return options
}

// notSupportedInThisVersion refuses anything that would reach the external system: its provider is deferred in
// this version, so a request handed to it would never be dispatched or decided.
func notSupportedInThisVersion(t models.DelegatedPolicyType) error {
	return errutil.BadRequest("%s is not supported in this version", t.Name())
}

// DelegatedCallback is a decision notification from an external system. It carries no decision: an accepted one
// only starts a read-back of the decision.
type DelegatedCallback struct {
	Token      *string
	Event      models.DelegatedCallbackEvent
	ExternalID string
}

// delegatedCallbackPayload is the data of the event an accepted callback emits. Pods of the previous release
// consume it, so its field names never change.
type delegatedCallbackPayload struct {
	DelegatedRequestID string                        `json:"delegatedRequestId"`
	ApprovalRequestID  string                        `json:"approvalRequestId"`
	OrgID              string                        `json:"orgId"`
	Event              models.DelegatedCallbackEvent `json:"event"`
	ExternalID         string                        `json:"externalId"`
}

// rejectCallback logs why and returns the one neutral refusal every rejected callback gets, so a caller cannot
// tell an unknown record from a bad token.
func (s *Service) rejectCallback(ctx context.Context, reason string, attrs ...any) error {
	s.logger.WarnContext(ctx, "Delegated approval callback rejected: "+reason, attrs...)
	return errutil.Forbidden(delegatedCallbackRejectedMessage).WithName("PermissionDeniedError")
}

// HandleDelegatedCallback checks the callback's token against the one issued for the request and, once per
// read-back window, emits the event that reads the decision back. Every refusal is the same 403.
func (s *Service) HandleDelegatedCallback(ctx context.Context, in DelegatedCallback) error {
	found, err := s.deps.Stores.DelegatedRequests.FindByProviderRequestID(ctx, in.ExternalID)
	if err != nil {
		return err
	}
	if found == nil {
		return s.rejectCallback(ctx, "no request matches the external ID", slog.String("externalId", in.ExternalID))
	}
	delegated := found.Request
	logAttrs := []any{slog.String("delegatedRequestId", delegated.ID()), slog.String("externalId", in.ExternalID)}

	if in.Token == nil || !strings.HasPrefix(*in.Token, DelegatedCallbackTokenPrefix) {
		return s.rejectCallback(ctx, "missing or malformed token", logAttrs...)
	}
	if !delegated.HasCallbackToken() {
		return s.rejectCallback(ctx, "request has no callback token", logAttrs...)
	}
	cipher, err := s.deps.ProjectCiphers.ProjectCipher(ctx, found.ProjectID)
	if err != nil {
		return err
	}
	stored, err := cipher.Decrypt(delegated.EncryptedCallbackToken())
	if err != nil {
		return errutil.InternalServer("Failed to read the callback token").WithErrf("approvals.HandleDelegatedCallback(delegatedRequest=%s): %w", delegated.ID(), err)
	}
	if subtle.ConstantTimeCompare([]byte(*in.Token), stored) != 1 {
		return s.rejectCallback(ctx, "token mismatch", logAttrs...)
	}
	if !delegated.IsWaitingApproval() {
		return s.rejectCallback(ctx, "request is not awaiting a decision", append(logAttrs, slog.String("status", string(delegated.Status())))...)
	}

	payload := delegatedCallbackPayload{
		DelegatedRequestID: delegated.ID(), ApprovalRequestID: delegated.RequestID(), OrgID: found.OrganizationID,
		Event: in.Event, ExternalID: in.ExternalID,
	}
	var outcome string
	var attempts int
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		if _, err := st.Requests.FindByIDForUpdate(ctx, delegated.RequestID()); err != nil {
			return err
		}
		now := s.deps.Now()
		claimed, err := st.DelegatedRequests.ClaimDecisionRead(ctx, delegated.ID(), now.Add(-delegatedDecisionReadClaimTTL), now)
		if err != nil {
			return err
		}
		if claimed == nil {
			current, err := st.DelegatedRequests.FindByIDPrimary(ctx, delegated.ID())
			if err != nil {
				return err
			}
			if current == nil || !current.IsWaitingApproval() {
				outcome = "closed"
				return nil
			}
			outcome, attempts = "deduplicated", current.CallbackAttempts()
			return nil
		}

		counted, err := st.DelegatedRequests.IncrementCallbackAttempts(ctx, delegated.ID())
		if err != nil {
			return err
		}
		attempts = claimed.CallbackAttempts() + 1
		if counted != nil {
			attempts = counted.CallbackAttempts()
		}
		if attempts > delegatedCallbackMaxAttempts {
			outcome = "exhausted"
			_, err := s.closeDelegatedRequest(ctx, &st, tx, delegated, models.TransitionFail(delegatedCallbackAttemptsExhaustedReason), models.ClosureCancelled)
			return err
		}

		outcome = "accepted"
		return s.deps.Outbox.EmitIn(ctx, tx, []OutboxEvent{{
			ID:   uuid.NewSHA1(delegatedCallbackEventIDNamespace, fmt.Appendf(nil, "%s:%d", delegated.ID(), attempts)),
			Type: string(in.Event),
			Data: payload,
		}})
	})
	if err != nil {
		return err
	}
	switch outcome {
	case "closed":
		return s.rejectCallback(ctx, "request is not awaiting a decision", logAttrs...)
	case "exhausted":
		return s.rejectCallback(ctx, "callback attempts exhausted", append(logAttrs, slog.Int("attempts", attempts))...)
	}
	s.logger.InfoContext(ctx, "Delegated approval callback "+outcome, append(logAttrs,
		slog.String("approvalRequestId", delegated.RequestID()), slog.String("event", string(in.Event)), slog.Int("callbackAttempts", attempts))...)
	return nil
}

// closeDelegatedRequest applies a transition that ends the delegated row and, only if it applied, cancels or
// expires the approval request with it, so a row already decided keeps its outcome. The caller has locked the
// approval request first: every writer of both rows takes them in that order.
func (s *Service) closeDelegatedRequest(ctx context.Context, st *store.Stores, tx *pgtx.Tx, delegated *models.DelegatedRequest, transition *models.DelegatedTransition, closure models.RequestClosure) (bool, error) {
	applied, err := st.DelegatedRequests.Apply(ctx, delegated.ID(), transition)
	if err != nil || applied == nil {
		return false, err
	}
	return true, s.closePendingRequest(ctx, st, tx, delegated.RequestID(), closure)
}

// closePendingRequest cancels or expires a still-pending request and emits its closure.
func (s *Service) closePendingRequest(ctx context.Context, st *store.Stores, tx *pgtx.Tx, requestID string, closure models.RequestClosure) error {
	request, err := st.Requests.FindByIDForUpdate(ctx, requestID)
	if err != nil || request == nil || !request.IsPending() {
		return err
	}
	event := RequestCancelled
	switch closure {
	case models.ClosureExpired:
		event = RequestExpired
		err = request.Expire(s.deps.Now())
	case models.ClosureCancelled:
		err = request.Cancel()
	}
	if err != nil {
		return err
	}
	closed, err := st.Requests.Save(ctx, request)
	if err != nil {
		return err
	}
	// A request of a type this server does not serve still closes; there is no product to tell.
	if t, typeErr := s.types.get(closed.Type()); typeErr == nil {
		return emitRequestEvent(ctx, tx, t, event, closed)
	}
	return nil
}

// DelegatedPolicyInput names the external system and the App Connection a policy hands its requests to.
type DelegatedPolicyInput struct {
	Type         models.DelegatedPolicyType
	ConnectionID string
}

// FindDelegatedPolicy returns the external system a policy hands its requests to, or nil.
func (s *Service) FindDelegatedPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) (*models.DelegatedPolicy, error) {
	var found *models.DelegatedPolicy
	err := s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) (err error) {
		found, err = st.DelegatedPolicies.FindByPolicyIDPrimary(ctx, policyID)
		return err
	})
	return found, err
}

// CreateDelegatedPolicy hands a policy's requests to an external system, in the product's transaction.
func (s *Service) CreateDelegatedPolicy(ctx context.Context, tx *pgtx.Tx, policyID string, in DelegatedPolicyInput) (*models.DelegatedPolicy, error) {
	if err := s.assertDelegatedPolicyAccepts(ctx, tx, policyID); err != nil {
		return nil, err
	}
	return nil, notSupportedInThisVersion(in.Type)
}

// UpdateDelegatedPolicy retargets a policy's external system. A change that names the same system and
// connection writes nothing.
func (s *Service) UpdateDelegatedPolicy(ctx context.Context, tx *pgtx.Tx, policyID string, policyType *models.DelegatedPolicyType, connectionID *string) (*models.DelegatedPolicy, error) {
	existing, err := s.FindDelegatedPolicy(ctx, tx, policyID)
	if err != nil {
		return nil, err
	}
	if existing == nil {
		return nil, errutil.NotFound("Approval policy with ID '%s' has no delegated approver configured", policyID)
	}
	if !existing.Retarget(policyType, connectionID) {
		return existing, nil
	}
	if err := s.assertDelegatedPolicyAccepts(ctx, tx, policyID); err != nil {
		return nil, err
	}
	return nil, notSupportedInThisVersion(existing.Type())
}

// DeleteDelegatedPolicy stops handing a policy's requests to an external system and returns what was removed.
func (s *Service) DeleteDelegatedPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) (*models.DelegatedPolicy, error) {
	var deleted *models.DelegatedPolicy
	err := s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) (err error) {
		deleted, err = st.DelegatedPolicies.DeleteByPolicyID(ctx, policyID)
		return err
	})
	return deleted, err
}

func (s *Service) assertDelegatedPolicyAccepts(ctx context.Context, tx *pgtx.Tx, policyID string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		policy, err := st.Policies.FindByID(ctx, policyID)
		if err != nil {
			return err
		}
		if policy == nil {
			return errutil.NotFound("Approval policy with ID '%s' not found", policyID)
		}
		return models.AssertPolicyTypeSupportsDelegation(policy.Type())
	})
}

// CreateDelegatedRequest hands a new approval request to its policy's external system, in the product's
// transaction.
func (s *Service) CreateDelegatedRequest(_ context.Context, _ *pgtx.Tx, request *models.Request, delegatedPolicy *models.DelegatedPolicy) (*models.DelegatedRequest, error) {
	if err := models.AssertPolicyTypeSupportsDelegation(request.Type()); err != nil {
		return nil, err
	}
	return nil, notSupportedInThisVersion(delegatedPolicy.Type())
}

// FindDelegatedRequest returns the delegated row of an approval request, or nil.
func (s *Service) FindDelegatedRequest(ctx context.Context, requestID string) (*models.DelegatedRequest, error) {
	return s.deps.Stores.DelegatedRequests.FindByRequestID(ctx, requestID)
}

// ListDelegatedRequests returns the delegated rows of the approval requests that have one.
func (s *Service) ListDelegatedRequests(ctx context.Context, requestIDs []string) ([]*models.DelegatedRequest, error) {
	return s.deps.Stores.DelegatedRequests.ListByRequestIDs(ctx, requestIDs)
}

// RetryDelegatedDispatch sends a request that failed to reach its external system again. The caller checks who
// may resend.
func (s *Service) RetryDelegatedDispatch(ctx context.Context, requestID string) (*models.DelegatedRequest, *models.DelegatedPolicy, error) {
	delegated, err := s.deps.Stores.DelegatedRequests.FindByRequestIDPrimary(ctx, requestID)
	if err != nil {
		return nil, nil, err
	}
	if delegated == nil {
		return nil, nil, errutil.BadRequest("Request with ID '%s' is not reviewed in an external approval system", requestID)
	}
	request, err := s.deps.Stores.Requests.FindByIDPrimary(ctx, requestID)
	if err != nil {
		return nil, nil, err
	}
	var delegatedPolicy *models.DelegatedPolicy
	if request != nil && request.PolicyID() != nil {
		if delegatedPolicy, err = s.deps.Stores.DelegatedPolicies.FindByPolicyID(ctx, *request.PolicyID()); err != nil {
			return nil, nil, err
		}
	}
	switch models.FindDelegatedBlocker(request, delegatedPolicy != nil, s.deps.Now()) {
	case models.DelegatedBlockerMissing, models.DelegatedBlockerNotPending:
		return nil, nil, errutil.BadRequest("Only pending requests can be sent again")
	case models.DelegatedBlockerExpired:
		return nil, nil, errutil.BadRequest("This request has expired. Create a new request instead.")
	case models.DelegatedBlockerPolicyRemoved:
		return nil, nil, errutil.BadRequest("The policy for this request no longer uses an external approval system. Create a new request instead.")
	}
	if !delegated.HasFailedDispatch() {
		return nil, nil, errutil.BadRequest("Only requests that failed to reach %s can be sent again", delegatedPolicy.Type().Name())
	}
	return nil, nil, notSupportedInThisVersion(delegatedPolicy.Type())
}

// CancelDelegatedRequest cancels a pending request and closes its delegated row, so a later decision from the
// external system is refused. The caller checks who may cancel. It returns nil when the request is gone or no
// longer pending.
func (s *Service) CancelDelegatedRequest(ctx context.Context, requestID string) (*models.Request, error) {
	var canceled *models.Request
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		locked, err := st.Requests.FindByIDForUpdate(ctx, requestID)
		if err != nil || locked == nil || !locked.IsPending() {
			return err
		}
		// Dispatch can move the row between the read and the write, so a lost write reads the row again.
		for range delegatedCancelAttempts {
			delegated, err := st.DelegatedRequests.FindByRequestIDPrimary(ctx, requestID)
			if err != nil {
				return err
			}
			if delegated == nil || delegated.IsFinal() {
				break
			}
			reason := fmt.Sprintf("This request was cancelled in Infisical, so a decision made in %s no longer applies.", delegated.ProviderType().Name()) //nolint:misspell // Message text shared with the TS backend.
			applied, err := st.DelegatedRequests.Apply(ctx, delegated.ID(), models.TransitionCancel(delegated.Status(), reason))
			if err != nil {
				return err
			}
			if applied != nil {
				break
			}
		}
		if err := s.closePendingRequest(ctx, &st, tx, requestID, models.ClosureCancelled); err != nil {
			return err
		}
		canceled, err = st.Requests.FindByIDForUpdate(ctx, requestID)
		return err
	})
	return canceled, err
}

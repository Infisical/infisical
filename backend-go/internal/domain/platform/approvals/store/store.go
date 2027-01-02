// Package store reads and writes the approval tables. A policy, a request and a grant each span several
// tables; every store returns the whole model.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
)

// ScopeFilter narrows a listing by scope. Any leaves the scope unconstrained; otherwise a nil Type matches
// rows with no scope, and a set Type matches that scope type and, when ID is set, that scope.
type ScopeFilter struct {
	Any  bool
	Type *string
	ID   *string
}

// AnyScope matches every scope.
func AnyScope() ScopeFilter { return ScopeFilter{Any: true} }

// PolicyFilter selects one type's policies in a project.
// ApproverSubjectFilter names one user or group in a project's policies, in one scope type (and scope) when set.
type ApproverSubjectFilter struct {
	ProjectID string
	ScopeType *string
	ScopeID   *string
	UserID    *string
	GroupID   *string
}

// UsersInScopeTypes names users in the policies of some scope types.
type UsersInScopeTypes struct {
	UserIDs    []string
	ScopeTypes []string
}

// RequestableScope is a scope a request can be raised in: its policy names approvers or has rules that can approve.
type RequestableScope struct {
	ScopeID      string
	HasApprovers bool
}

type PolicyFilter struct {
	Type      string
	ProjectID string
	Scope     ScopeFilter
	Primary   bool
}

// PolicyStore persists approval policies with their steps, approvers and bypassers.
type PolicyStore interface {
	FindByID(ctx context.Context, id string) (*models.Policy, error)
	// FindByIDForUpdate locks the policy row against concurrent edits and request creation.
	FindByIDForUpdate(ctx context.Context, id string) (*models.Policy, error)
	// FindByIDForShare locks the policy row against edits while letting other requests read it.
	FindByIDForShare(ctx context.Context, id string) (*models.Policy, error)
	ListByScope(ctx context.Context, filter PolicyFilter) ([]*models.Policy, error)
	FindOneInScope(ctx context.Context, policyType string, scopeType, scopeID *string) (*models.Policy, error)
	ListByIDs(ctx context.Context, ids []string) ([]*models.Policy, error)
	// ListInScopes returns the policies of one type governing any of scopeIDs.
	ListInScopes(ctx context.Context, policyType, scopeType string, scopeIDs []string) ([]*models.Policy, error)
	// DeleteInScope deletes the scope's policies, of one type when policyType is set.
	DeleteInScope(ctx context.Context, policyType *string, scopeType, scopeID string) error
	// RemoveStepApprover and RemoveBypasser drop one user or group from a project's policies; naming neither matches nothing.
	RemoveStepApprover(ctx context.Context, filter ApproverSubjectFilter) error
	RemoveBypasser(ctx context.Context, filter ApproverSubjectFilter) error
	// RemoveUserStepApprovers drops users from the steps of the projects' policies in scopeTypes.
	RemoveUserStepApprovers(ctx context.Context, users UsersInScopeTypes, projectIDs []string) error
	// RemoveUsersInOrgs drops users as approvers and bypassers from every policy in scopeTypes of the orgs' projects.
	RemoveUsersInOrgs(ctx context.Context, users UsersInScopeTypes, orgIDs []string) error
	// ListRequestableScopes returns which of scopeIDs hold a policy with approvers or auto-approval rules.
	ListRequestableScopes(ctx context.Context, policyType, scopeType string, scopeIDs []string) ([]RequestableScope, error)
	// Create refuses (400) a second policy for a scope that allows one.
	Create(ctx context.Context, policy *models.Policy) (*models.Policy, error)
	// Save writes only the parts the policy reports as changed.
	Save(ctx context.Context, policy *models.Policy) (*models.Policy, error)
	DeleteByID(ctx context.Context, id string) error
}

// RequesterFilter names a requester or grantee by the column that holds it.
type RequesterFilter struct {
	ID                string
	IsMachineIdentity bool
}

// RequestFilter selects one type's requests in a project.
type RequestFilter struct {
	Type      string
	ProjectID string
	Status    *models.RequestStatus
	Scope     ScopeFilter
}

// RequestStore persists approval requests with their steps, eligible approvers and decisions.
type RequestStore interface {
	FindByID(ctx context.Context, id string) (*models.Request, error)
	FindByIDPrimary(ctx context.Context, id string) (*models.Request, error)
	FindByIDForUpdate(ctx context.Context, id string) (*models.Request, error)
	ListByIDs(ctx context.Context, ids []string) ([]*models.Request, error)
	ListByIDsPrimary(ctx context.Context, ids []string) ([]*models.Request, error)
	// List returns newest first.
	List(ctx context.Context, filter RequestFilter) ([]*models.Request, error)
	ListPendingByRequester(ctx context.Context, requestType, projectID string, requester RequesterFilter) ([]*models.Request, error)
	ListPendingByPolicyForUpdate(ctx context.Context, policyID string) ([]*models.Request, error)
	Create(ctx context.Context, request *models.Request) (*models.Request, error)
	// Save writes the request only if it still has the status it was loaded with; otherwise it returns a 409.
	Save(ctx context.Context, request *models.Request) (*models.Request, error)
	// ClosePendingByPolicy moves a policy's pending requests to the closure's status and returns them.
	ClosePendingByPolicy(ctx context.Context, policyID string, closure models.RequestClosure) ([]*models.Request, error)
	// ClosePendingInScope moves one type's pending requests in a scope to the closure's status and returns them.
	ClosePendingInScope(ctx context.Context, policyType, scopeType, scopeID string, closure models.RequestClosure) ([]*models.Request, error)
	// ClosePendingByIDs moves the listed requests that are still pending to the closure's status and returns them.
	ClosePendingByIDs(ctx context.Context, ids []string, closure models.RequestClosure) ([]*models.Request, error)
	// DeleteInScope deletes the scope's requests, of one type when policyType is set.
	DeleteInScope(ctx context.Context, policyType *string, scopeType, scopeID string) error
	// CloseOpenByPolicy closes a policy's open (revisable) requests.
	CloseOpenByPolicy(ctx context.Context, policyID string) error
	// CloseOverdue expires up to limit pending requests past their expiry and returns them.
	CloseOverdue(ctx context.Context, now time.Time, limit int) ([]*models.Request, error)
}

// GrantFilter selects one type's grants in a project.
type GrantFilter struct {
	Type      string
	ProjectID string
	Status    *models.GrantStatus
	Grantee   *RequesterFilter
	Scope     *ScopeFilter
}

// GrantStore persists the grants approved requests issue.
type GrantStore interface {
	FindByID(ctx context.Context, id string) (*models.Grant, error)
	FindByIDPrimary(ctx context.Context, id string) (*models.Grant, error)
	FindByIDForUpdate(ctx context.Context, id string) (*models.Grant, error)
	List(ctx context.Context, filter GrantFilter) ([]*models.Grant, error)
	ListByRequestIDs(ctx context.Context, requestIDs []string) ([]*models.Grant, error)
	ListActiveByPolicy(ctx context.Context, policyID string) ([]*models.Grant, error)
	Create(ctx context.Context, grant *models.Grant) (*models.Grant, error)
	// Save writes the grant only if it still has the status it was loaded with; otherwise it returns a 409.
	Save(ctx context.Context, grant *models.Grant) (*models.Grant, error)
	// ExpireOverdue marks active grants past their expiry as expired and returns how many.
	ExpireOverdue(ctx context.Context, now time.Time) (int, error)
	// RevokeActiveByIDs revokes the listed grants that are still active and returns how many.
	RevokeActiveByIDs(ctx context.Context, ids []string, now time.Time) (int, error)
}

// DelegatedPolicyStore persists the external system a policy hands its requests to.
type DelegatedPolicyStore interface {
	FindByPolicyID(ctx context.Context, policyID string) (*models.DelegatedPolicy, error)
	// FindByPolicyIDPrimary reads the primary, for a worker woken by an event committed with the row.
	FindByPolicyIDPrimary(ctx context.Context, policyID string) (*models.DelegatedPolicy, error)
	// Create refuses (400) a second delegated approver for the same policy.
	Create(ctx context.Context, policy *models.DelegatedPolicy) (*models.DelegatedPolicy, error)
	Save(ctx context.Context, policy *models.DelegatedPolicy) (*models.DelegatedPolicy, error)
	DeleteByPolicyID(ctx context.Context, policyID string) (*models.DelegatedPolicy, error)
}

// DelegatedRequestInScope is a delegated request with the organization and project of its approval request.
type DelegatedRequestInScope struct {
	Request        *models.DelegatedRequest
	OrganizationID string
	ProjectID      string
}

// DelegatedRequestStore persists approval requests handed to an external system.
type DelegatedRequestStore interface {
	FindByID(ctx context.Context, id string) (*models.DelegatedRequest, error)
	FindByIDPrimary(ctx context.Context, id string) (*models.DelegatedRequest, error)
	FindByRequestID(ctx context.Context, requestID string) (*models.DelegatedRequest, error)
	FindByRequestIDPrimary(ctx context.Context, requestID string) (*models.DelegatedRequest, error)
	ListByRequestIDs(ctx context.Context, requestIDs []string) ([]*models.DelegatedRequest, error)
	// FindByProviderRequestID reads the primary: the callback that asks may arrive right after dispatch.
	FindByProviderRequestID(ctx context.Context, providerRequestID string) (*DelegatedRequestInScope, error)
	// Create refuses (400) a second delegated request for the same approval request.
	Create(ctx context.Context, request *models.DelegatedRequest) (*models.DelegatedRequest, error)
	// Apply runs the transition as one conditional update and returns nil to the loser of a race.
	Apply(ctx context.Context, id string, transition *models.DelegatedTransition) (*models.DelegatedRequest, error)
	// IssueCallbackToken stores the token only if none is stored yet and reports whether it did.
	IssueCallbackToken(ctx context.Context, id string, encrypted []byte) (bool, error)
	// ClaimDecisionRead marks a waiting request as being read back, unless another read-back claimed it after
	// staleBefore. It returns nil when the claim is not taken.
	ClaimDecisionRead(ctx context.Context, id string, staleBefore, now time.Time) (*models.DelegatedRequest, error)
	IncrementCallbackAttempts(ctx context.Context, id string) (*models.DelegatedRequest, error)
}

// Stores is the set a use case works with inside one transaction.
type Stores struct {
	Policies          PolicyStore
	Requests          RequestStore
	Grants            GrantStore
	DelegatedPolicies DelegatedPolicyStore
	DelegatedRequests DelegatedRequestStore
	AutoApproval      AutoApprovalStore
}

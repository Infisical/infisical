package service

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ScopeTarget is where a policy lives: always a project, and optionally a narrower scope inside it.
type ScopeTarget struct {
	OrgID     string
	ProjectID string
	ScopeType *string
	ScopeID   *string
}

// Scope is a place narrower than a project where a product keeps policies (a PAM folder, a PKI application),
// with the product's own answer to who manages policies there.
type Scope struct {
	Type                    models.PolicyScope
	ResolveProjectID        func(ctx context.Context, scopeID string) (string, error)
	AssertCanManagePolicies func(ctx context.Context, actor *auth.Identity, projectID, scopeID string, action models.PolicyManagementAction) error
	CanReadRequests         func(ctx context.Context, actor *auth.Identity, projectID, scopeID string) (bool, error)
	CanReadGrants           func(ctx context.Context, actor *auth.Identity, projectID, scopeID string) (bool, error)
	AssertCanRevokeGrants   func(ctx context.Context, actor *auth.Identity, projectID, scopeID string) error
}

type GrantSpec struct {
	Attributes json.RawMessage
	ExpiresAt  *time.Time
}

type RequestEvent string

const (
	RequestRequested RequestEvent = "requested"
	RequestApproved  RequestEvent = "approved"
	RequestRejected  RequestEvent = "rejected"
	RequestBypassed  RequestEvent = "bypassed"
	RequestCancelled RequestEvent = RequestEvent(models.ClosureCancelled)
	RequestExpired   RequestEvent = "expired"
)

// Type is what a product registers to put one of its actions behind approval. The approvals domain owns
// policies, requests and grants; the product owns every rule about its own resources, supplied here as hooks.
// A nil optional hook means the product has no such rule.
type Type struct {
	Name string
	// ProjectWide allows policies at the project scope, managed by project admins.
	ProjectWide bool
	Scopes      []Scope

	// OnePerScope refuses a second policy for a scope that already has one.
	OnePerScope   bool
	RequiredScope *models.PolicyScope
	// AutoApproval is what the type lets auto-approval rules check.
	AutoApproval models.AutoApprovalFeatures
	// SupportsBreakGlass allows soft enforcement and bypassers.
	SupportsBreakGlass bool

	// ValidatePolicyInput checks the product-specific conditions and constraints of a policy being saved.
	ValidatePolicyInput func(conditions, constraints json.RawMessage) error
	// MergeConstraints combines stored constraints with an update that may carry only some of them.
	MergeConstraints  func(stored, update json.RawMessage) (json.RawMessage, error)
	AssertPlanAllows  func(ctx context.Context, actor *auth.Identity, projectID string) error
	AssertWithinLimit func(ctx context.Context, actor *auth.Identity) error

	// FilterActiveApprovers returns the approvers who still have the access reviewing needs.
	FilterActiveApprovers func(ctx context.Context, target ScopeTarget, approvers []models.Approver) ([]models.Approver, error)
	// DescribeIneligible words the refusal of approvers FilterActiveApprovers dropped; "" uses the default.
	DescribeIneligible func(ctx context.Context, target ScopeTarget, ineligible []models.Approver, as string) (string, error)

	MatchPolicy            func(ctx context.Context, projectID string, inputs json.RawMessage) (*models.Policy, error)
	NoMatchMessage         string
	ValidateConstraints    func(policy *models.Policy, inputs json.RawMessage) error
	AssertCanSubmit        func(ctx context.Context, actor *auth.Identity, projectID string) error
	AssertCanCreate        func(ctx context.Context, actor *auth.Identity, policy *models.Policy, input *CreateRequestInput) error
	AssertCanStayPending   func(ctx context.Context, actor *auth.Identity, projectID string, input *CreateRequestInput) error
	CancelMessage          string
	RevokeMessage          string
	RequesterCanReject     bool
	RequireCurrentPolicy   bool
	ReviewRefusal          string
	PolicyGoneRefusal      string
	GroupLostAccessRefusal string
	FilterReviewers        func(ctx context.Context, tx *pgtx.Tx, target ScopeTarget, approvers []models.Approver) ([]models.Approver, error)
	CanSelfApprove         func(ctx context.Context, request *models.Request) error
	ValidateRequest        func(ctx context.Context, request *models.Request) error
	FindBlockedRequestIDs  func(ctx context.Context, requests []*models.Request) ([]string, error)
	CanBreakGlass          func(ctx context.Context, actor *auth.Identity, policy *models.Policy, request *models.Request, reviewer models.ApproverIdentity) (bool, error)

	PrepareGrant      func(ctx context.Context, request *models.Request, bypassReason *string) (GrantSpec, error)
	ApplyGrantInTx    func(ctx context.Context, tx *pgtx.Tx, request *models.Request, grant *models.Grant) error
	RevokeGrantsInTx  func(ctx context.Context, tx *pgtx.Tx, actorID string, grants []*models.Grant) error
	MatchesGrant      func(attributes, inputs json.RawMessage) bool
	GrantHasStarted   func(attributes json.RawMessage, now time.Time) bool
	AssertCanRevoke   func(ctx context.Context, actor *auth.Identity, grant *models.Grant, request *models.Request) error
	AssertCanWithdraw func(request *models.Request, activeGrants []*models.Grant, now time.Time) error
	RunAfterCommit    func(ctx context.Context, actor *auth.Identity, request *models.Request) error
	AnnounceEachStep  bool
	EmitRequestEvent  func(ctx context.Context, tx *pgtx.Tx, event RequestEvent, request *models.Request) error

	// OnRejected undoes what the product prepared for a request that will now never be approved.
	OnRejected func(ctx context.Context, request *models.Request) error
}

func (t *Type) scope(scopeType *string) *Scope {
	if scopeType == nil {
		return nil
	}
	for i := range t.Scopes {
		if string(t.Scopes[i].Type) == *scopeType {
			return &t.Scopes[i]
		}
	}
	return nil
}

func (t *Type) refuseScope(scope string) error {
	if !t.ProjectWide && len(t.Scopes) == 1 {
		return errutil.BadRequest("%s policies must use the %s scope", t.Name, t.Scopes[0].Type)
	}
	return errutil.BadRequest("Unsupported scope: %s", scope)
}

// registry holds the approval types products registered at startup.
type registry struct {
	mu    sync.RWMutex
	types map[string]*Type
}

func (r *registry) register(t *Type) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.types == nil {
		r.types = map[string]*Type{}
	}
	registered := *t
	r.types[t.Name] = &registered
}

// get returns the registered type, or a 501 while the product that owns it has not registered one.
func (r *registry) get(policyType string) (*Type, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if t, ok := r.types[policyType]; ok {
		return t, nil
	}
	return nil, errutil.NotImplemented("Approval policies of type %s are not available yet", policyType)
}

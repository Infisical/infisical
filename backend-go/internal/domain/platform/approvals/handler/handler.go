// Package handler serves /api/v1/approval-policies/{policyType} and /api/v1/delegated-approvals.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	middlewares "github.com/infisical/api/internal/platform/httpx/middleware"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditAction names the audit events the policy routes record.
type AuditAction string

const (
	AuditPolicyCreate AuditAction = "create"
	AuditPolicyList   AuditAction = "list"
	AuditPolicyGet    AuditAction = "get"
	AuditPolicyUpdate AuditAction = "update"
	AuditPolicyDelete AuditAction = "delete"
)

// AuditEvent is one policy route's audit record. Only the fields the action's event carries are set.
type AuditEvent struct {
	Action     AuditAction
	ProjectID  string
	PolicyType string
	PolicyID   string
	Name       string
	Count      int
	Request    *models.Request
	GrantID    string
	Status     string
	Comment    *string
	Reason     *string
	Duration   string
}

// Audit records an audit event for the acting identity. It never fails the request.
type Audit interface {
	Record(ctx context.Context, actor *auth.Identity, event *AuditEvent)
}

// TypeRoutes says which endpoints a policy type exposes.
type TypeRoutes struct {
	// AutoApprovalOnly is a type whose policies are managed on another product's routes.
	AutoApprovalOnly bool
	// AllowRequestCreation lets callers open a request directly.
	AllowRequestCreation bool
	RequestAuthModes     []auth.AuthMode
}

type RequesterLookup interface {
	UserDisplayName(ctx context.Context, actor *auth.Identity) (string, error)
}

type Handler struct {
	svc        *service.Service
	audit      Audit
	types      map[string]TypeRoutes
	requesters RequesterLookup
}

func New(svc *service.Service, audit Audit, types map[string]TypeRoutes, requesters RequesterLookup) *Handler {
	return &Handler{svc: svc, audit: audit, types: types, requesters: requesters}
}

type (
	Approver struct {
		Type string `json:"type" validate:"required,oneof=user group"`
		ID   string `json:"id" validate:"required,uuid"`
	}
	stepBody struct {
		Name              *string    `json:"name" validate:"omitempty,min=1,max=128"`
		RequiredApprovals int        `json:"requiredApprovals" validate:"min=1,max=100"`
		NotifyApprovers   *bool      `json:"notifyApprovers"`
		Approvers         []Approver `json:"approvers" validate:"required,dive"`
	}
	// Step is a stored policy step: a name that was never set and a null notify flag are left out.
	Step struct {
		RequiredApprovals int        `json:"requiredApprovals"`
		Approvers         []Approver `json:"approvers"`
		Name              *string    `json:"name,omitempty"`
		NotifyApprovers   *bool      `json:"notifyApprovers,omitempty"`
	}
	AutoApprovalInput struct {
		ID           string `json:"id"`
		ConnectionID string `json:"connectionId"`
		Subject      string `json:"subject"`
	}
	AutoApprovalCondition struct {
		ID                   string   `json:"id"`
		ConnectionID         *string  `json:"connectionId"`
		Subject              string   `json:"subject"`
		Constraint           string   `json:"constraint"`
		Values               []string `json:"values"`
		Prompt               *string  `json:"prompt"`
		ContextConnectionIDs []string `json:"contextConnectionIds"`
	}
	AutoApprovalRule struct {
		ID         string                  `json:"id"`
		Name       string                  `json:"name"`
		Conditions []AutoApprovalCondition `json:"conditions"`
	}
	AutoApproval struct {
		Inputs []AutoApprovalInput `json:"inputs"`
		Rules  []AutoApprovalRule  `json:"rules"`
	}
	// Policy is the wire shape of a policy. Steps is []Step, or the steps as sent on create.
	Policy struct {
		ID                         string          `json:"id"`
		ProjectID                  string          `json:"projectId"`
		OrganizationID             string          `json:"organizationId"`
		Type                       string          `json:"type"`
		Name                       string          `json:"name"`
		IsActive                   *bool           `json:"isActive"`
		MaxRequestTTL              *string         `json:"maxRequestTtl"`
		Conditions                 json.RawMessage `json:"conditions"`
		Constraints                json.RawMessage `json:"constraints"`
		BypassForMachineIdentities bool            `json:"bypassForMachineIdentities"`
		EnforcementLevel           string          `json:"enforcementLevel"`
		ScopeType                  *string         `json:"scopeType"`
		ScopeID                    *string         `json:"scopeId"`
		CreatedAt                  time.Time       `json:"createdAt"`
		UpdatedAt                  time.Time       `json:"updatedAt"`
		Steps                      any             `json:"steps"`
		Bypassers                  []Approver      `json:"bypassers"`
		AutoApproval               AutoApproval    `json:"autoApproval"`
	}

	autoApprovalBody struct {
		Inputs []struct {
			ConnectionID string `json:"connectionId" validate:"required,uuid"`
			Subject      string `json:"subject" validate:"required,max=64"`
		} `json:"inputs" validate:"max=10,dive"`
		Rules []struct {
			Name       string `json:"name" validate:"required,max=128"`
			Conditions []struct {
				ConnectionID         *string  `json:"connectionId" validate:"omitempty,uuid"`
				Subject              string   `json:"subject" validate:"required,max=64"`
				Constraint           string   `json:"constraint" validate:"required,max=64"`
				Values               []string `json:"values" validate:"max=50,dive,required,max=255"`
				Prompt               *string  `json:"prompt" validate:"omitempty,max=4000"`
				ContextConnectionIDs []string `json:"contextConnectionIds" validate:"max=5,dive,uuid"`
			} `json:"conditions" validate:"min=1,max=20,dive"`
		} `json:"rules" validate:"max=20,dive"`
	}
	createPolicyReq struct {
		PolicyType string `path:"policyType"`
		Body       struct {
			Scope                      string            `json:"scope" validate:"required,oneof=project pki-application pki-signer pam-folder"`
			ScopeID                    string            `json:"scopeId" validate:"required,uuid"`
			Name                       string            `json:"name" validate:"required,min=1,max=128"`
			MaxRequestTTL              *string           `json:"maxRequestTtl"`
			Conditions                 json.RawMessage   `json:"conditions"`
			Constraints                json.RawMessage   `json:"constraints"`
			Steps                      []stepBody        `json:"steps" validate:"required,dive"`
			BypassForMachineIdentities bool              `json:"bypassForMachineIdentities"`
			EnforcementLevel           string            `json:"enforcementLevel" validate:"omitempty,oneof=hard soft"`
			Bypassers                  []Approver        `json:"bypassers" validate:"max=100,dive"`
			AutoApproval               *autoApprovalBody `json:"autoApproval"`
		}
	}
	updatePolicyReq struct {
		PolicyType string `path:"policyType"`
		PolicyID   string `path:"policyId" validate:"uuid"`
		Body       struct {
			Name *string `json:"name" validate:"omitempty,min=1,max=128"`
			// MaxRequestTTL tells an absent key (keep) from null (clear).
			MaxRequestTTL              json.RawMessage   `json:"maxRequestTtl"`
			Conditions                 json.RawMessage   `json:"conditions"`
			Constraints                json.RawMessage   `json:"constraints"`
			Steps                      *[]stepBody       `json:"steps" validate:"omitempty,dive"`
			BypassForMachineIdentities *bool             `json:"bypassForMachineIdentities"`
			EnforcementLevel           *string           `json:"enforcementLevel" validate:"omitempty,oneof=hard soft"`
			Bypassers                  *[]Approver       `json:"bypassers" validate:"omitempty,max=100,dive"`
			AutoApproval               *autoApprovalBody `json:"autoApproval"`
		}
	}
	listPoliciesReq struct {
		PolicyType string `path:"policyType"`
		Scope      string `query:"scope" validate:"required,oneof=project pki-application pki-signer pam-folder"`
		ID         string `query:"id" validate:"required,uuid"`
	}
	policyIDReq struct {
		PolicyType string `path:"policyType"`
		PolicyID   string `path:"policyId" validate:"uuid"`
	}
	policyRes struct {
		Policy Policy `json:"policy"`
	}
	listPoliciesRes struct {
		Policies []Policy `json:"policies"`
	}
	deletePolicyRes struct {
		PolicyID string `json:"policyId"`
	}
)

func toApprovers(approvers []models.Approver) []Approver {
	out := make([]Approver, len(approvers))
	for i, approver := range approvers {
		out[i] = Approver{Type: string(approver.Type), ID: approver.ID}
	}
	return out
}

func fromApprovers(approvers []Approver) []models.Approver {
	out := make([]models.Approver, len(approvers))
	for i, approver := range approvers {
		out[i] = models.Approver{Type: models.ApproverType(approver.Type), ID: approver.ID}
	}
	return out
}

func fromSteps(steps []stepBody) []models.PolicyStep {
	out := make([]models.PolicyStep, len(steps))
	for i, step := range steps {
		out[i] = models.PolicyStep{
			Name: step.Name, RequiredApprovals: step.RequiredApprovals, NotifyApprovers: step.NotifyApprovers,
			Approvers: fromApprovers(step.Approvers),
		}
	}
	return out
}

// envelope is the versioned wrapper the API has always returned conditions and constraints in.
func envelope(key string, value json.RawMessage) json.RawMessage {
	if len(value) == 0 {
		value = json.RawMessage("null")
	}
	out, err := json.Marshal(map[string]any{"version": 1, key: value})
	if err != nil {
		return nil
	}
	return out
}

func toPolicy(policy *models.Policy, autoApproval *models.AutoApprovalConfig) Policy {
	rec := policy.Record()
	steps := make([]Step, len(rec.Steps))
	for i, step := range rec.Steps {
		steps[i] = Step{RequiredApprovals: step.RequiredApprovals, Approvers: toApprovers(step.Approvers), NotifyApprovers: step.NotifyApprovers}
		if step.Name != nil && *step.Name != "" {
			steps[i].Name = step.Name
		}
	}
	return Policy{
		ID: rec.ID, ProjectID: rec.ProjectID, OrganizationID: rec.OrganizationID, Type: rec.Type, Name: rec.Name,
		IsActive: rec.IsActive, MaxRequestTTL: rec.MaxRequestTTL,
		Conditions: envelope("conditions", rec.Conditions), Constraints: envelope("constraints", rec.Constraints),
		BypassForMachineIdentities: rec.BypassForMachineIdentities, EnforcementLevel: string(rec.EnforcementLevel),
		ScopeType: rec.ScopeType, ScopeID: rec.ScopeID, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		Steps: steps, Bypassers: toApprovers(rec.Bypassers),
		AutoApproval: toAutoApproval(autoApproval),
	}
}

const (
	minRequestTTL = time.Hour
	maxRequestTTL = 30 * 24 * time.Hour
)

func validateMaxRequestTTL(ttl *string) error {
	if ttl == nil {
		return nil
	}
	duration, ok := models.ParseDuration(*ttl)
	if !ok || duration < minRequestTTL || duration > maxRequestTTL {
		return errutil.Invalid("Duration must be between 1 hour and 30 days", "maxRequestTtl")
	}
	return nil
}

func (b *autoApprovalBody) toModel() *models.AutoApprovalConfig {
	if b == nil {
		return nil
	}
	config := &models.AutoApprovalConfig{}
	for _, input := range b.Inputs {
		config.Inputs = append(config.Inputs, models.AutoApprovalInput{ConnectionID: input.ConnectionID, Subject: input.Subject})
	}
	for _, rule := range b.Rules {
		built := models.AutoApprovalRule{Name: rule.Name}
		for _, c := range rule.Conditions {
			built.Conditions = append(built.Conditions, models.AutoApprovalCondition{
				ConnectionID: c.ConnectionID, Subject: c.Subject, Constraint: c.Constraint, Values: c.Values,
				Prompt: c.Prompt, ContextConnectionIDs: c.ContextConnectionIDs,
			})
		}
		config.Rules = append(config.Rules, built)
	}
	return config
}

func toAutoApproval(config *models.AutoApprovalConfig) AutoApproval {
	out := AutoApproval{Inputs: []AutoApprovalInput{}, Rules: []AutoApprovalRule{}}
	if config == nil {
		return out
	}
	for _, input := range config.Inputs {
		out.Inputs = append(out.Inputs, AutoApprovalInput{ID: input.ID, ConnectionID: input.ConnectionID, Subject: input.Subject})
	}
	for i := range config.Rules {
		rule := AutoApprovalRule{ID: config.Rules[i].ID, Name: config.Rules[i].Name, Conditions: []AutoApprovalCondition{}}
		for _, c := range config.Rules[i].Conditions {
			rule.Conditions = append(rule.Conditions, AutoApprovalCondition{
				ID: c.ID, ConnectionID: c.ConnectionID, Subject: c.Subject, Constraint: c.Constraint,
				Values: c.Values, Prompt: c.Prompt, ContextConnectionIDs: c.ContextConnectionIDs,
			})
		}
		out.Rules = append(out.Rules, rule)
	}
	return out
}

// routesFor returns the endpoints a policy type exposes, or the 404 an unmounted path gets.
func (h *Handler) routesFor(ctx context.Context, policyType string) (TypeRoutes, error) {
	routes, ok := h.types[policyType]
	if !ok {
		return TypeRoutes{}, routeNotFound(ctx)
	}
	return routes, nil
}

func routeNotFound(ctx context.Context) error {
	req := route.Request(ctx)
	return errutil.NotFound("Route %s:%s not found", req.Method, req.URL.Path).WithName("Not Found")
}

// policyRoutes refuses a type that has no policy endpoints here.
func (h *Handler) policyRoutes(ctx context.Context, policyType string) error {
	routes, err := h.routesFor(ctx, policyType)
	if err != nil {
		return err
	}
	if routes.AutoApprovalOnly {
		return routeNotFound(ctx)
	}
	return nil
}

// Register mounts the policy routes; the caller supplies the /api/v1/approval-policies prefix.
func (h *Handler) Register(r *route.Router) {
	r.Mux().MethodNotAllowed(middlewares.NotFound)
	types := make([]string, 0, len(h.types))
	for policyType := range h.types {
		types = append(types, policyType)
	}
	slices.Sort(types)
	for _, policyType := range types {
		switch {
		case h.types[policyType].AutoApprovalOnly:
			h.registerUnported(r, policyType)
		case h.types[policyType].AllowRequestCreation:
			h.registerAutoApproval(r, policyType)
		}
		if !h.types[policyType].AutoApprovalOnly {
			h.registerPolicies(r, policyType)
			h.registerRequests(r, policyType)
			h.registerGrants(r, policyType)
		}
	}
}

func registerTypeRoute[Req, Res any](r *route.Router, policyType string, rt route.Route[Req, Res]) {
	rt.Path = strings.Replace(rt.Path, "{policyType}", policyType, 1)
	rt.Middleware = append(rt.Middleware, func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			chi.RouteContext(req.Context()).URLParams.Add("policyType", policyType)
			next.ServeHTTP(w, req)
		})
	})
	route.Register(r, rt)
}

func (h *Handler) registerPolicies(r *route.Router, policyType string) {
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"Approval Policies"}

	registerTypeRoute(r, policyType, route.Route[createPolicyReq, policyRes]{
		Method: http.MethodPost, Path: "/{policyType}",
		OperationID: "createApprovalPolicy", Description: "Create approval policy", Tags: tags,
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *createPolicyReq) (*policyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.policyRoutes(ctx, req.PolicyType); err != nil {
				return nil, err
			}
			body := req.Body
			if err := validateMaxRequestTTL(body.MaxRequestTTL); err != nil {
				return nil, err
			}
			enforcement := models.EnforcementHard
			if body.EnforcementLevel != "" {
				enforcement = models.EnforcementLevel(body.EnforcementLevel)
			}
			policy, err := h.svc.CreatePolicy(ctx, actor, req.PolicyType, &service.CreatePolicyInput{
				Scope: models.PolicyScope(body.Scope), ScopeID: body.ScopeID, Name: body.Name, MaxRequestTTL: body.MaxRequestTTL,
				Conditions: body.Conditions, Constraints: body.Constraints, Steps: fromSteps(body.Steps),
				BypassForMachineIdentities: body.BypassForMachineIdentities, EnforcementLevel: enforcement,
				Bypassers: fromApprovers(body.Bypassers), AutoApproval: body.AutoApproval.toModel(),
			})
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &AuditEvent{Action: AuditPolicyCreate, ProjectID: policy.ProjectID(), PolicyType: req.PolicyType, Name: policy.Name()})

			// The created policy answers with the steps and bypassers exactly as they were sent.
			configs, err := h.svc.AutoApprovalConfigs(ctx, policy)
			if err != nil {
				return nil, err
			}
			res := toPolicy(policy, configs[policy.ID()])
			res.Steps = body.Steps
			res.Bypassers = body.Bypassers
			if res.Bypassers == nil {
				res.Bypassers = []Approver{}
			}
			return &policyRes{Policy: res}, nil
		},
	})

	registerTypeRoute(r, policyType, route.Route[listPoliciesReq, listPoliciesRes]{
		Method: http.MethodGet, Path: "/{policyType}",
		OperationID: "listApprovalPolicies", Description: "List approval policies", Tags: tags,
		RateLimit: route.ReadLimit, Auth: manage,
		Handler: func(ctx context.Context, req *listPoliciesReq) (*listPoliciesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.policyRoutes(ctx, req.PolicyType); err != nil {
				return nil, err
			}
			policies, projectID, err := h.svc.ListPolicies(ctx, actor, req.PolicyType, models.PolicyScope(req.Scope), req.ID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &AuditEvent{Action: AuditPolicyList, ProjectID: projectID, PolicyType: req.PolicyType, Count: len(policies)})
			configs, err := h.svc.AutoApprovalConfigs(ctx, policies...)
			if err != nil {
				return nil, err
			}
			res := &listPoliciesRes{Policies: make([]Policy, len(policies))}
			for i, policy := range policies {
				res.Policies[i] = toPolicy(policy, configs[policy.ID()])
			}
			return res, nil
		},
	})

	registerTypeRoute(r, policyType, route.Route[policyIDReq, policyRes]{
		Method: http.MethodGet, Path: "/{policyType}/{policyId}",
		OperationID: "getApprovalPolicy", Description: "Get approval policy", Tags: tags,
		RateLimit: route.ReadLimit, Auth: manage,
		Handler: func(ctx context.Context, req *policyIDReq) (*policyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.policyRoutes(ctx, req.PolicyType); err != nil {
				return nil, err
			}
			policy, err := h.svc.GetPolicy(ctx, actor, req.PolicyType, req.PolicyID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &AuditEvent{
				Action: AuditPolicyGet, ProjectID: policy.ProjectID(), PolicyType: req.PolicyType, PolicyID: policy.ID(), Name: policy.Name(),
			})
			configs, err := h.svc.AutoApprovalConfigs(ctx, policy)
			if err != nil {
				return nil, err
			}
			return &policyRes{Policy: toPolicy(policy, configs[policy.ID()])}, nil
		},
	})

	registerTypeRoute(r, policyType, route.Route[updatePolicyReq, policyRes]{
		Method: http.MethodPatch, Path: "/{policyType}/{policyId}",
		OperationID: "updateApprovalPolicy", Description: "Update approval policy", Tags: tags,
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *updatePolicyReq) (*policyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.policyRoutes(ctx, req.PolicyType); err != nil {
				return nil, err
			}
			body := req.Body
			in := service.UpdatePolicyInput{
				Name: body.Name, Conditions: body.Conditions, Constraints: body.Constraints,
				BypassForMachineIdentities: body.BypassForMachineIdentities, AutoApproval: body.AutoApproval.toModel(),
			}
			switch {
			case string(body.MaxRequestTTL) == "null":
				in.ClearMaxRequestTTL = true
			case body.MaxRequestTTL != nil:
				var ttl string
				if err := json.Unmarshal(body.MaxRequestTTL, &ttl); err != nil {
					return nil, errutil.Invalid("Expected string", "maxRequestTtl")
				}
				if err := validateMaxRequestTTL(&ttl); err != nil {
					return nil, err
				}
				in.MaxRequestTTL = &ttl
			}
			if body.Steps != nil {
				steps := fromSteps(*body.Steps)
				in.Steps = &steps
			}
			if body.EnforcementLevel != nil {
				level := models.EnforcementLevel(*body.EnforcementLevel)
				in.EnforcementLevel = &level
			}
			if body.Bypassers != nil {
				bypassers := fromApprovers(*body.Bypassers)
				in.Bypassers = &bypassers
			}
			policy, err := h.svc.UpdatePolicy(ctx, actor, req.PolicyType, req.PolicyID, &in)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &AuditEvent{
				Action: AuditPolicyUpdate, ProjectID: policy.ProjectID(), PolicyType: req.PolicyType, PolicyID: policy.ID(), Name: policy.Name(),
			})
			configs, err := h.svc.AutoApprovalConfigs(ctx, policy)
			if err != nil {
				return nil, err
			}
			return &policyRes{Policy: toPolicy(policy, configs[policy.ID()])}, nil
		},
	})

	registerTypeRoute(r, policyType, route.Route[policyIDReq, deletePolicyRes]{
		Method: http.MethodDelete, Path: "/{policyType}/{policyId}",
		OperationID: "deleteApprovalPolicy", Description: "Delete approval policy", Tags: tags,
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *policyIDReq) (*deletePolicyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.policyRoutes(ctx, req.PolicyType); err != nil {
				return nil, err
			}
			projectID, err := h.svc.DeletePolicy(ctx, actor, req.PolicyType, req.PolicyID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &AuditEvent{Action: AuditPolicyDelete, ProjectID: projectID, PolicyType: req.PolicyType, PolicyID: req.PolicyID})
			return &deletePolicyRes{PolicyID: req.PolicyID}, nil
		},
	})

}

// AutoApprovalBody is the autoApproval request field, shared with product routes that create approval policies.
type AutoApprovalBody = autoApprovalBody

func (b *autoApprovalBody) Config() *models.AutoApprovalConfig { return b.toModel() }

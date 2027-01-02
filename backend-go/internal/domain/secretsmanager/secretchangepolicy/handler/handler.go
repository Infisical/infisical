// Package handler serves /api/v2/secret-approvals and its deprecated /api/v1 alias.
package handler

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Telemetry interface {
	Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any)
}

type Handler struct {
	svc       *service.Service
	telemetry Telemetry
}

func New(svc *service.Service, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, telemetry: telemetry}
}

type Environment struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
	Slug string    `json:"slug"`
}

type Policy struct {
	ID                         uuid.UUID     `json:"id"`
	Name                       string        `json:"name"`
	SecretPath                 string        `json:"secretPath"`
	Approvals                  int           `json:"approvals"`
	EnvID                      uuid.UUID     `json:"envId"`
	CreatedAt                  time.Time     `json:"createdAt"`
	UpdatedAt                  time.Time     `json:"updatedAt"`
	EnforcementLevel           string        `json:"enforcementLevel"`
	DeletedAt                  *time.Time    `json:"deletedAt"`
	AllowedSelfApprovals       bool          `json:"allowedSelfApprovals"`
	BypassForMachineIdentities bool          `json:"bypassForMachineIdentities"`
	Environment                Environment   `json:"environment"`
	Environments               []Environment `json:"environments"`
	ProjectID                  string        `json:"projectId"`
	EnforceOnSecretImports     bool          `json:"enforceOnSecretImports"`
}

type Approver struct {
	ID   string `json:"id"`
	Type string `json:"type"`
}

// NamedApprover carries username only for users, where it may be null.
type NamedApprover struct {
	ID       string   `json:"id"`
	Type     string   `json:"type"`
	Username **string `json:"username,omitempty"`
}

type AutoApprovalInput struct {
	ID           string `json:"id"`
	ConnectionID string `json:"connectionId"`
	Subject      string `json:"subject"`
}

type AutoApprovalCondition struct {
	ID                   string   `json:"id"`
	ConnectionID         *string  `json:"connectionId"`
	Subject              string   `json:"subject"`
	Constraint           string   `json:"constraint"`
	Values               []string `json:"values"`
	Prompt               *string  `json:"prompt"`
	ContextConnectionIDs []string `json:"contextConnectionIds"`
}

type AutoApprovalRule struct {
	ID         string                  `json:"id"`
	Name       string                  `json:"name"`
	Conditions []AutoApprovalCondition `json:"conditions"`
}

type AutoApproval struct {
	Inputs []AutoApprovalInput `json:"inputs"`
	Rules  []AutoApprovalRule  `json:"rules"`
}

type ListedPolicy struct {
	Policy
	AutoApproval AutoApproval `json:"autoApproval"`
	Approvers    []Approver   `json:"approvers"`
	Bypassers    []Approver   `json:"bypassers"`
}

type DetailedPolicy struct {
	Policy
	AutoApproval AutoApproval    `json:"autoApproval"`
	Approvers    []NamedApprover `json:"approvers"`
	Bypassers    []NamedApprover `json:"bypassers"`
}

type UserApprover struct {
	UserID string `json:"userId"`
}

type FolderPolicy struct {
	Policy
	UserApprovers []UserApprover `json:"userApprovers"`
}

type BoardPolicy struct {
	FolderPolicy
	HasAutoApproval bool `json:"hasAutoApproval"`
}

func toEnvironment(e models.Environment) Environment {
	return Environment{ID: e.ID, Name: e.Name, Slug: e.Slug}
}

func toPolicy(p *models.Policy) Policy {
	rec := p.Record()
	envs := make([]Environment, 0, len(rec.Environments))
	for _, e := range p.Environments() {
		envs = append(envs, toEnvironment(e))
	}
	return Policy{ID: rec.ID, Name: rec.Name, SecretPath: p.SecretPath(), Approvals: p.Approvals(), EnvID: p.Environment().ID,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, EnforcementLevel: rec.EnforcementLevel,
		AllowedSelfApprovals: p.AllowedSelfApprovals(), BypassForMachineIdentities: p.BypassForMachineIdentities(),
		Environment: toEnvironment(p.Environment()), Environments: envs, ProjectID: rec.ProjectID,
		EnforceOnSecretImports: p.EnforceOnSecretImports()}
}

func toApprovers(list []models.Approver) []Approver {
	out := make([]Approver, len(list))
	for i, a := range list {
		out[i] = Approver{ID: a.ID, Type: string(a.Type)}
	}
	return out
}

func toNamedApprovers(list []models.Approver) []NamedApprover {
	out := make([]NamedApprover, len(list))
	for i, a := range list {
		out[i] = NamedApprover{ID: a.ID, Type: string(a.Type)}
		if a.Type == models.ApproverUser {
			out[i].Username = &a.Username
		}
	}
	return out
}

func toAutoApproval(config *approvalmodels.AutoApprovalConfig) AutoApproval {
	out := AutoApproval{Inputs: []AutoApprovalInput{}, Rules: []AutoApprovalRule{}}
	if config == nil {
		return out
	}
	for _, in := range config.Inputs {
		out.Inputs = append(out.Inputs, AutoApprovalInput{ID: in.ID, ConnectionID: in.ConnectionID, Subject: in.Subject})
	}
	for _, rule := range config.Rules {
		r := AutoApprovalRule{ID: rule.ID, Name: rule.Name, Conditions: []AutoApprovalCondition{}}
		for _, c := range rule.Conditions {
			r.Conditions = append(r.Conditions, AutoApprovalCondition{ID: c.ID, ConnectionID: c.ConnectionID, Subject: c.Subject,
				Constraint: c.Constraint, Values: c.Values, Prompt: c.Prompt, ContextConnectionIDs: c.ContextConnectionIDs})
		}
		out.Rules = append(out.Rules, r)
	}
	return out
}

func toFolderPolicy(p *models.Policy) FolderPolicy {
	ids := p.Record().UserApproverIDs
	users := make([]UserApprover, len(ids))
	for i, id := range ids {
		users[i] = UserApprover{UserID: id}
	}
	return FolderPolicy{Policy: toPolicy(p), UserApprovers: users}
}

type listReq struct {
	ProjectID string `query:"projectId"`
}

type listV1Req struct {
	WorkspaceID string `query:"workspaceId"`
}

type listRes struct {
	Approvals []ListedPolicy `json:"approvals"`
}

type getReq struct {
	SapID string `path:"sapId"`
}

type changedRes struct {
	Approval ChangedPolicy `json:"approval"`
}

// ChangedPolicy is what a write returns; a deleted policy carries no auto-approval key.
type ChangedPolicy struct {
	Policy
	AutoApproval *AutoApproval `json:"autoApproval,omitempty"`
}

type getRes struct {
	Approval DetailedPolicy `json:"approval"`
}

type boardReq struct {
	ProjectID   string `query:"projectId"`
	Environment string `query:"environment"`
	SecretPath  string `query:"secretPath"`
}

type boardV1Req struct {
	WorkspaceID string `query:"workspaceId"`
	Environment string `query:"environment"`
	SecretPath  string `query:"secretPath"`
}

type boardRes struct {
	Policy *BoardPolicy `json:"policy,omitempty"`
}

type boardV1Res struct {
	Policy *FolderPolicy `json:"policy,omitempty"`
}

var (
	jwtOAuth         = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	jwtIdentityOAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	jwtIdentity      = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
)

func (h *Handler) delete(ctx context.Context, sapID string, event telemetrymodels.Event) (*changedRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	p, err := h.svc.Delete(ctx, actor, sapID)
	if err != nil {
		return nil, err
	}
	wire := toPolicy(p)
	now := time.Now().UTC()
	wire.DeletedAt = &now
	if event != "" {
		h.telemetry.Record(ctx, actor, event, map[string]any{"policyId": wire.ID.String(), "projectId": wire.ProjectID})
	}
	return &changedRes{Approval: ChangedPolicy{Policy: wire}}, nil
}

func (h *Handler) list(ctx context.Context, projectID string) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	policies, err := h.svc.List(ctx, actor, strings.TrimSpace(projectID))
	if err != nil {
		return nil, err
	}
	out := make([]ListedPolicy, len(policies))
	for i, p := range policies {
		rec := p.Policy.Record()
		out[i] = ListedPolicy{Policy: toPolicy(p.Policy), AutoApproval: toAutoApproval(p.AutoApproval),
			Approvers: toApprovers(rec.Approvers), Bypassers: toApprovers(rec.Bypassers)}
	}
	return &listRes{Approvals: out}, nil
}

func (h *Handler) get(ctx context.Context, req *getReq) (*getRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	p, err := h.svc.Get(ctx, actor, req.SapID)
	if err != nil {
		return nil, err
	}
	rec := p.Policy.Record()
	return &getRes{Approval: DetailedPolicy{Policy: toPolicy(p.Policy), AutoApproval: toAutoApproval(p.AutoApproval),
		Approvers: toNamedApprovers(rec.Approvers), Bypassers: toNamedApprovers(rec.Bypassers)}}, nil
}

func trimmedPath(secretPath string) string { return strings.TrimSpace(secretPath) }

// RegisterV2 adds the read routes mounted under /api/v2/secret-approvals.
func (h *Handler) RegisterV2(r *route.Router) {
	h.registerWritesV2(r)
	route.Register(r, route.Route[listReq, listRes]{
		Method: "GET", Path: "/", OperationID: "listSecretApprovalPolicies", Description: "List secret approval policies",
		RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) { return h.list(ctx, req.ProjectID) },
	})
	route.Register(r, route.Route[boardReq, boardRes]{
		Method: "GET", Path: "/board", OperationID: "getSecretApprovalPolicyBoard", Description: "Get secret approval policy board",
		RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *boardReq) (*boardRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			p, hasRules, err := h.svc.Board(ctx, actor, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.Environment), trimmedPath(req.SecretPath))
			if err != nil || p == nil {
				return &boardRes{}, err
			}
			return &boardRes{Policy: &BoardPolicy{FolderPolicy: toFolderPolicy(p), HasAutoApproval: hasRules}}, nil
		},
	})
	route.Register(r, route.Route[getReq, changedRes]{
		Method: "DELETE", Path: "/{sapId}", OperationID: "deleteSecretApprovalPolicy", Description: "Delete secret approval policy",
		RateLimit: route.WriteLimit, Auth: jwtIdentity,
		Handler: func(ctx context.Context, req *getReq) (*changedRes, error) {
			return h.delete(ctx, req.SapID, telemetrymodels.EventSecretApprovalPolicyDeleted)
		},
	})
	route.Register(r, route.Route[getReq, getRes]{
		Method: "GET", Path: "/{sapId}", OperationID: "getSecretApprovalPolicy", Description: "Get secret approval policy",
		RateLimit: route.ReadLimit, Auth: jwtIdentityOAuth, Handler: h.get,
	})
}

// RegisterV1 adds the deprecated read routes mounted under /api/v1/secret-approvals, which carry no operationId.
func (h *Handler) RegisterV1(r *route.Router) {
	h.registerWritesV1(r)
	route.Register(r, route.Route[listV1Req, listRes]{
		Method: "GET", Path: "/", Description: "List secret approval policies", RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *listV1Req) (*listRes, error) { return h.list(ctx, req.WorkspaceID) },
	})
	route.Register(r, route.Route[boardV1Req, boardV1Res]{
		Method: "GET", Path: "/board", Description: "Get secret approval policy board", RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *boardV1Req) (*boardV1Res, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			p, err := h.svc.PolicyOfFolder(ctx, actor, strings.TrimSpace(req.WorkspaceID), strings.TrimSpace(req.Environment), trimmedPath(req.SecretPath))
			if err != nil || p == nil {
				return &boardV1Res{}, err
			}
			folder := toFolderPolicy(p)
			return &boardV1Res{Policy: &folder}, nil
		},
	})
	route.Register(r, route.Route[getReq, changedRes]{
		Method: "DELETE", Path: "/{sapId}", Description: "Delete secret approval policy", RateLimit: route.WriteLimit, Auth: jwtIdentity,
		Handler: func(ctx context.Context, req *getReq) (*changedRes, error) { return h.delete(ctx, req.SapID, "") },
	})
	route.Register(r, route.Route[getReq, getRes]{
		Method: "GET", Path: "/{sapId}", Description: "Get secret approval policy", RateLimit: route.ReadLimit,
		Auth: jwtIdentityOAuth, Handler: h.get,
	})
}

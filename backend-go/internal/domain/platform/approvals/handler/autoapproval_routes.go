package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	maxAutoApprovalOptionValues      = 50
	maxAutoApprovalOptionValueLength = 255
)

type autoApprovalScopeQuery struct {
	PolicyType string             `path:"policyType"`
	Scope      models.PolicyScope `query:"scope" validate:"required,oneof=project pki-application pki-signer pam-folder"`
	ID         string             `query:"id" validate:"required,max=36"`
}

func (q *autoApprovalScopeQuery) validate() error {
	q.ID = strings.TrimSpace(q.ID)
	if q.ID == "" {
		return errutil.Invalid("String must contain at least 1 character(s)", "id")
	}
	if q.Scope != models.PolicyScopeProject {
		if _, err := uuid.Parse(q.ID); err != nil {
			return errutil.Invalid(fmt.Sprintf("Invalid %s ID", q.Scope), "id")
		}
	}
	return nil
}

func (q *autoApprovalScopeQuery) input() service.ScopeInput {
	return service.ScopeInput{Scope: q.Scope, ScopeID: q.ID}
}

type autoApprovalOptionsQuery struct {
	PolicyType   string             `path:"policyType"`
	Scope        models.PolicyScope `query:"scope" validate:"required,oneof=project pki-application pki-signer pam-folder"`
	ID           string             `query:"id" validate:"required,max=36"`
	ConnectionID string             `query:"connectionId" validate:"required,uuid"`
	Subject      string             `query:"subject" validate:"required,max=64"`
	Constraint   string             `query:"constraint" validate:"required,max=64"`
	Search       *string            `query:"search" validate:"omitempty,max=255"`
	Siblings     *string            `query:"siblings"`
	Selected     *string            `query:"selected"`
}

func (q *autoApprovalOptionsQuery) validate() error {
	scope := q.scope()
	if err := scope.validate(); err != nil {
		return err
	}
	q.ID = scope.ID
	if strings.TrimSpace(q.Subject) == "" {
		return errutil.Invalid("String must contain at least 1 character(s)", "subject")
	}
	if strings.TrimSpace(q.Constraint) == "" {
		return errutil.Invalid("String must contain at least 1 character(s)", "constraint")
	}
	if q.Siblings != nil {
		var siblings map[string][]string
		if !json.Valid([]byte(*q.Siblings)) {
			return errutil.Invalid("siblings must be a JSON object", "siblings")
		}
		if err := json.Unmarshal([]byte(*q.Siblings), &siblings); err != nil || siblings == nil || !validOptionValueMap(siblings) {
			return errutil.Invalid("siblings must map each constraint to a list of values", "siblings")
		}
	}
	if q.Selected != nil {
		var selected []string
		if !json.Valid([]byte(*q.Selected)) {
			return errutil.Invalid("selected must be a JSON array", "selected")
		}
		if err := json.Unmarshal([]byte(*q.Selected), &selected); err != nil || selected == nil || !validOptionValues(selected) {
			return errutil.Invalid("selected must be a list of at most 50 values", "selected")
		}
	}
	return nil
}

func (q *autoApprovalOptionsQuery) scope() *autoApprovalScopeQuery {
	return &autoApprovalScopeQuery{PolicyType: q.PolicyType, Scope: q.Scope, ID: q.ID}
}

func validOptionValueMap(m map[string][]string) bool {
	for key, values := range m {
		if strings.TrimSpace(key) == "" || values == nil || !validOptionValues(values) {
			return false
		}
	}
	return true
}

func validOptionValues(values []string) bool {
	if len(values) > maxAutoApprovalOptionValues {
		return false
	}
	for _, v := range values {
		v = strings.TrimSpace(v)
		if v == "" || len(v) > maxAutoApprovalOptionValueLength {
			return false
		}
	}
	return true
}

type autoApprovalCatalogConnection struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	App  string `json:"app"`
}

type autoApprovalCatalogAI struct {
	Model              *string                         `json:"model"`
	ContextApps        []string                        `json:"contextApps"`
	ContextConnections []autoApprovalCatalogConnection `json:"contextConnections"`
}

type autoApprovalCatalogRes struct {
	Apps          []string                        `json:"apps"`
	FieldApps     []string                        `json:"fieldApps"`
	RequesterApps []string                        `json:"requesterApps"`
	AI            autoApprovalCatalogAI           `json:"ai"`
	Connections   []autoApprovalCatalogConnection `json:"connections"`
}

type autoApprovalOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

type autoApprovalOptionsRes struct {
	Options []autoApprovalOption `json:"options"`
}

func (h *Handler) registerAutoApproval(r *route.Router, policyType string) {
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"Approval Policies"}

	registerTypeRoute(r, policyType, route.Route[autoApprovalScopeQuery, autoApprovalCatalogRes]{
		Method: http.MethodGet, Path: "/{policyType}/auto-approval/catalog", OperationID: "getApprovalPolicyAutoApprovalCatalog",
		Description: "List the App Connections auto-approval rules can use for a policy's scope, with what each one can check",
		Tags:        tags, RateLimit: route.ReadLimit, Auth: manage,
		Validate: func(_ context.Context, req *autoApprovalScopeQuery) error { return req.validate() },
		Handler: func(ctx context.Context, req *autoApprovalScopeQuery) (*autoApprovalCatalogRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if _, err := h.svc.GetAutoApprovalCatalog(ctx, actor, req.PolicyType, req.input()); err != nil {
				return nil, err
			}
			return &autoApprovalCatalogRes{
				Apps: []string{}, FieldApps: []string{}, RequesterApps: []string{},
				AI:          autoApprovalCatalogAI{ContextApps: []string{}, ContextConnections: []autoApprovalCatalogConnection{}},
				Connections: []autoApprovalCatalogConnection{},
			}, nil
		},
	})

	registerTypeRoute(r, policyType, route.Route[autoApprovalOptionsQuery, autoApprovalOptionsRes]{
		Method: http.MethodGet, Path: "/{policyType}/auto-approval/options", OperationID: "listApprovalPolicyAutoApprovalOptions",
		Description: "List the values a condition can check, read from the connected service",
		Tags:        tags, RateLimit: route.ReadLimit, Auth: manage,
		Validate: func(_ context.Context, req *autoApprovalOptionsQuery) error { return req.validate() },
		Handler: func(ctx context.Context, req *autoApprovalOptionsQuery) (*autoApprovalOptionsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return nil, h.svc.ListAutoApprovalOptions(ctx, actor, req.PolicyType, req.scope().input())
		},
	})
}

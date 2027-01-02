package handler

import (
	"context"
	"encoding/json"
	"math"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/requestid"
)

type ProjectAccessNotifier interface {
	NotifyOrgAdminSelfGrant(context.Context, *models.Project, uuid.UUID) error
}

type listOrgProjectsReq struct {
	Search string        `query:"search"`
	Offset coercedNumber `query:"offset" default:"0"`
	Limit  coercedNumber `query:"limit" default:"50"`
}

type coercedNumber float64

func (n *coercedNumber) UnmarshalText(text []byte) error {
	s := strings.TrimSpace(string(text))
	switch {
	case s == "":
		*n = 0
	case s == "Infinity" || s == "+Infinity":
		*n = coercedNumber(math.Inf(1))
	case s == "-Infinity":
		*n = coercedNumber(math.Inf(-1))
	case len(s) > 2 && s[0] == '0' && strings.ContainsRune("xXbBoO", rune(s[1])):
		base := map[byte]int{'x': 16, 'b': 2, 'o': 8}[s[1]|32]
		if v, ok := new(big.Int).SetString(s[2:], base); ok && v.Sign() >= 0 && s[2] != '+' && s[2] != '-' {
			f, _ := v.Float64()
			*n = coercedNumber(f)
		} else {
			*n = coercedNumber(math.NaN())
		}
	default:
		val, err := strconv.ParseFloat(s, 64)
		if strings.ContainsAny(s, "_xXpP") || (err != nil && !math.IsInf(val, 0)) || strings.Contains(strings.ToLower(s), "inf") {
			val = math.NaN()
		}
		*n = coercedNumber(val)
	}
	return nil
}

type listOrgProjectsRes struct {
	Projects []project `json:"projects"`
	Count    int       `json:"count"`
	issues   []orgProjectQueryIssue
}

type orgProjectQueryIssue struct {
	Code      string   `json:"code"`
	Expected  string   `json:"expected,omitempty"`
	Received  string   `json:"received,omitempty"`
	Maximum   int      `json:"maximum,omitempty"`
	Type      string   `json:"type,omitempty"`
	Inclusive *bool    `json:"inclusive,omitempty"`
	Exact     *bool    `json:"exact,omitempty"`
	Message   string   `json:"message"`
	Path      []string `json:"path"`
}

func (res *listOrgProjectsRes) Respond(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if len(res.issues) != 0 {
		w.WriteHeader(http.StatusUnprocessableEntity)
		return json.NewEncoder(w).Encode(httpx.ErrorBody{
			ReqID: requestid.FromContext(r.Context()), StatusCode: http.StatusUnprocessableEntity,
			Error: "ValidationFailure", Message: res.issues,
		})
	}
	return json.NewEncoder(w).Encode(res)
}

func (req *listOrgProjectsReq) queryIssues(r *http.Request) []orgProjectQueryIssue {
	query := r.URL.Query()
	var issues []orgProjectQueryIssue
	if !query.Has("search") {
		req.Search = ""
	}
	if !query.Has("limit") {
		req.Limit = 50
	}
	if !query.Has("offset") {
		req.Offset = 0
	}
	if len(query["search"]) > 1 {
		issues = append(issues, orgProjectQueryIssue{Code: "invalid_type", Expected: "string", Received: "array",
			Message: "Expected string, received array", Path: []string{"search"}})
	}
	for _, p := range []struct {
		name string
		val  coercedNumber
	}{{"offset", req.Offset}, {"limit", req.Limit}} {
		if len(query[p.name]) > 1 || math.IsNaN(float64(p.val)) {
			issues = append(issues, orgProjectQueryIssue{Code: "invalid_type", Expected: "number", Received: "nan",
				Message: "Expected number, received nan", Path: []string{p.name}})
		} else if p.name == "limit" && p.val > 100 {
			issues = append(issues, orgProjectQueryIssue{Code: "too_big", Maximum: 100, Type: "number", Inclusive: new(true), Exact: new(false),
				Message: "Number must be less than or equal to 100", Path: []string{"limit"}})
		}
	}
	return issues
}

type grantOrgAdminReq struct {
	ProjectID string `path:"projectId"`
}

type grantOrgAdminMembership struct {
	ID        uuid.UUID `json:"id"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
	UserID    uuid.UUID `json:"userId"`
	ProjectID string    `json:"projectId"`
}

type grantOrgAdminRes struct {
	Membership grantOrgAdminMembership `json:"membership"`
}

func (h *Handler) RegisterOrgAdmin(r *route.Router, notifier ProjectAccessNotifier) {
	route.Register(r, route.Route[listOrgProjectsReq, listOrgProjectsRes]{
		Method: http.MethodGet, Path: "/projects",
		OperationID: "listOrganizationProjects", RateLimit: route.ReadLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: h.listOrgProjects,
	})
	route.Register(r, route.Route[grantOrgAdminReq, grantOrgAdminRes]{
		Method: http.MethodPost, Path: "/projects/{projectId}/grant-admin-access",
		OperationID: "grantOrganizationAdminProjectAccess", RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *grantOrgAdminReq) (*grantOrgAdminRes, error) {
			return h.grantOrgAdminAccess(ctx, req, notifier)
		},
	})
}

func (h *Handler) listOrgProjects(ctx context.Context, req *listOrgProjectsReq) (*listOrgProjectsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if issues := req.queryIssues(route.Request(ctx)); len(issues) > 0 {
		return &listOrgProjectsRes{issues: issues}, nil
	}
	found, count, err := h.svc.ListOrgProjects(ctx, actor, service.OrgProjectsPage{Search: req.Search, Limit: float64(req.Limit), Offset: float64(req.Offset)})
	if err != nil {
		return nil, err
	}
	out := &listOrgProjectsRes{Projects: make([]project, 0, len(found)), Count: count}
	for _, p := range found {
		out.Projects = append(out.Projects, toProject(p))
	}
	return out, nil
}

func (h *Handler) grantOrgAdminAccess(ctx context.Context, req *grantOrgAdminReq, notifier ProjectAccessNotifier) (*grantOrgAdminRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	grant, err := h.svc.GrantAdminAccessAsOrgAdmin(ctx, actor, req.ProjectID)
	if err != nil {
		return nil, err
	}
	if grant.IsNewMember {
		if err := notifier.NotifyOrgAdminSelfGrant(ctx, grant.Project, actor.ActorID); err != nil {
			return nil, err
		}
	}
	if actor.AuthMode == auth.AuthModeJWT || actor.AuthMode == auth.AuthModeOAuth {
		name := grant.Project.Name()
		h.record(ctx, actor, req.ProjectID, auditlog.EventTypeOrgAdminAccessProject, auditlog.OrgAdminAccessProjectEventMetadata{
			UserID: actor.ActorID.String(), Username: actor.Username, Email: actor.Email, ProjectID: req.ProjectID, ProjectName: &name,
		})
	}
	return &grantOrgAdminRes{Membership: grantOrgAdminMembership{
		ID: grant.Membership.ID(), CreatedAt: grant.Membership.CreatedAt(), UpdatedAt: grant.Membership.UpdatedAt(),
		UserID: actor.ActorID, ProjectID: req.ProjectID,
	}}, nil
}

// Package handler exposes an Agent Vault project's members: listing them, adding them, changing their role and
// removing them.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-membership-router.ts.
package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	avhandler "github.com/infisical/api/internal/domain/agentvault/agentvault/handler"
	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc      *service.Service
	projects avhandler.ProjectResolver
	audit    AuditLog
}

func New(svc *service.Service, projects avhandler.ProjectResolver, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: auditLog}
}

var tags = []string{"Agent Vault Members"}

type (
	listReq struct {
		ProjectID *string `query:"projectId"`
		ActorType *string `query:"actorType" enum:"user,machineIdentity,group"`
		Search    *string `query:"search"`
		Limit     int     `query:"limit" default:"20"`
		Offset    int     `query:"offset" default:"0"`
		input     service.ListInput
	}
	// actorRes carries the fields of every kind; MarshalJSON writes only those of its type.
	actorRes  struct{ models.Actor }
	memberRes struct {
		models.Member
	}
	listRes struct {
		Members    []memberRes `json:"members"`
		TotalCount int         `json:"totalCount"`
	}
	availableRes struct {
		Actors     []actorRes `json:"actors"`
		TotalCount int        `json:"totalCount"`
	}
)

func actorFields(a models.Actor) map[string]any {
	switch a.Type {
	case models.TypeMachineIdentity:
		return map[string]any{"type": a.Type, "id": a.ID, "name": a.Name, "isManagedByAgentVault": a.IsManagedByAgentVault, "orgId": a.OrgID}
	case models.TypeGroup:
		return map[string]any{"type": a.Type, "id": a.ID, "name": a.Name}
	case models.TypeUser:
	}
	return map[string]any{"type": a.Type, "id": a.ID, "username": a.Username, "email": a.Email, "firstName": a.FirstName,
		"lastName": a.LastName, "isOrgMembershipPending": a.IsOrgMembershipPending}
}

func (a actorRes) MarshalJSON() ([]byte, error) { return marshal(actorFields(a.Actor)) }

func (m memberRes) MarshalJSON() ([]byte, error) { return marshal(MemberFields(m.Member)) }

// MemberFields is a member as AgentVaultProductMemberSchema writes it.
func MemberFields(m models.Member) map[string]any {
	fields := actorFields(m.Actor)
	fields["role"], fields["isActive"], fields["addedAt"] = m.Role, m.IsActive, m.AddedAt.UTC().Format(time.RFC3339Nano)
	return fields
}

var controlChars = regexp.MustCompile(`[\x00-\x1f\x7f]`)

const controlCharsMessage = "This can't contain line breaks or other control characters. Check for a stray newline if you pasted it."

func validateList(_ context.Context, req *listReq) error {
	in, issues := ListQuery(req.ActorType, req.Search, req.Limit, req.Offset)
	req.input = in
	return errutil.Issues(append(avhandler.CheckProjectID(req.ProjectID, "projectId"), issues...)...)
}

// ListQuery checks an actor list's actorType, search, limit and offset, as agentVaultListQuery does.
func ListQuery(actorType, search *string, limit, offset int) (service.ListInput, []errutil.Issue) {
	var issues []errutil.Issue
	in := service.ListInput{Limit: limit, Offset: offset}
	if actorType != nil {
		t := models.Type(*actorType)
		if !t.Valid() {
			issues = append(issues, errutil.InvalidEnum([]string{"user", "machineIdentity", "group"}, *actorType, "actorType"))
		}
		in.Type = &t
	}
	if search != nil {
		in.Search = strings.TrimSpace(*search)
		if len([]rune(in.Search)) > 255 {
			issues = append(issues, errutil.TooBig(errutil.SizeString, 255, "String must contain at most 255 character(s)", "search"))
		} else if controlChars.MatchString(in.Search) {
			issues = append(issues, errutil.Custom(controlCharsMessage, "search"))
		}
	}
	if limit < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeNumber, 1, "Number must be greater than or equal to 1", "limit"))
	} else if limit > 100 {
		issues = append(issues, errutil.TooBig(errutil.SizeNumber, 100, "Number must be less than or equal to 100", "limit"))
	}
	if offset < 0 {
		issues = append(issues, errutil.TooSmall(errutil.SizeNumber, 0, "Number must be greater than or equal to 0", "offset"))
	} else if offset > 10000 {
		issues = append(issues, errutil.TooBig(errutil.SizeNumber, 10000, "Number must be less than or equal to 10000", "offset"))
	}
	return in, issues
}

func (h *Handler) resolve(ctx context.Context, req *listReq) (*auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	req.input.ProjectID, err = avhandler.RequestedProjectID(ctx, h.projects, actor, req.ProjectID, avhandler.FromQuery)
	return actor, err
}

func (h *Handler) Register(r *route.Router) {
	h.registerChanges(r)
	withOAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listAgentVaultMembers", Tags: tags,
		Description: "List the users, groups and machine identities that are members of an Agent Vault project",
		RateLimit:   route.ReadLimit, Auth: withOAuth, Validate: validateList,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := h.resolve(ctx, req)
			if err != nil {
				return nil, err
			}
			members, total, err := h.svc.List(ctx, actor, req.input)
			if err != nil {
				return nil, err
			}
			out := &listRes{Members: make([]memberRes, len(members)), TotalCount: total}
			for i, m := range members {
				out.Members[i] = memberRes{m}
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[listReq, availableRes]{
		Method: http.MethodGet, Path: "/available", OperationID: "listAvailableAgentVaultMembers", Tags: tags,
		Description: "List the users, groups and machine identities in the organization that can be added to an Agent Vault project",
		RateLimit:   route.ReadLimit, Auth: withOAuth, Validate: validateList,
		Handler: func(ctx context.Context, req *listReq) (*availableRes, error) {
			actor, err := h.resolve(ctx, req)
			if err != nil {
				return nil, err
			}
			actors, total, err := h.svc.ListAvailable(ctx, actor, req.input)
			if err != nil {
				return nil, err
			}
			out := &availableRes{Actors: make([]actorRes, len(actors)), TotalCount: total}
			for i, a := range actors {
				out.Actors[i] = actorRes{a}
			}
			return out, nil
		},
	})
}

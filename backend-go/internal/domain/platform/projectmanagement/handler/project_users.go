package handler

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type projectUsersReq struct {
	ProjectID           string  `path:"projectId"`
	IncludeGroupMembers string  `query:"includeGroupMembers" default:"false" validate:"oneof=true false" enum:"true,false"`
	Roles               *string `query:"roles"`
}

type projectUserRole struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	CustomRoleID             *uuid.UUID `json:"customRoleId"`
	CustomRoleName           *string    `json:"customRoleName"`
	CustomRoleSlug           *string    `json:"customRoleSlug"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode"`
	TemporaryRange           *string    `json:"temporaryRange"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
}

type projectUserIdentity struct {
	Email                  *string   `json:"email"`
	Username               string    `json:"username"`
	FirstName              *string   `json:"firstName"`
	LastName               *string   `json:"lastName"`
	ID                     uuid.UUID `json:"id"`
	PublicKey              string    `json:"publicKey"`
	IsOrgMembershipActive  bool      `json:"isOrgMembershipActive"`
	IsOrgMembershipPending bool      `json:"isOrgMembershipPending"`
}

type projectUserProject struct {
	Name string `json:"name"`
	ID   string `json:"id"`
}

type projectUser struct {
	ID            uuid.UUID           `json:"id"`
	UserID        uuid.UUID           `json:"userId"`
	ProjectID     string              `json:"projectId"`
	IsGroupMember bool                `json:"isGroupMember"`
	User          projectUserIdentity `json:"user"`
	Project       projectUserProject  `json:"project"`
	Roles         []projectUserRole   `json:"roles"`
}

type projectUsersRes struct {
	Users []projectUser `json:"users"`
}

// roleSlug accepts what slugify(value, { lowercase: true }) leaves unchanged.
var roleSlug = regexp.MustCompile(`^[a-z0-9$*_+~.()'"!:@-]*$`)

func roleFilter(raw *string) ([]string, error) {
	if raw == nil {
		return nil, nil
	}
	decoded, err := url.PathUnescape(strings.TrimSpace(*raw))
	if err != nil {
		return nil, errutil.Invalid("URI malformed", "roles")
	}
	var roles []string
	for _, slug := range strings.Split(decoded, ",") {
		if decoded != "" && !roleSlug.MatchString(strings.TrimSpace(slug)) {
			return nil, errutil.Invalid("Invalid input", "roles")
		}
		if slug != "" {
			roles = append(roles, slug)
		}
	}
	return roles, nil
}

func (h *Handler) registerProjectUsers(r *route.Router) {
	route.Register(r, route.Route[projectUsersReq, projectUsersRes]{
		Method:      http.MethodGet,
		Path:        "/{projectId}/users",
		OperationID: "listProjectUsers",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *projectUsersReq) error {
			_, err := roleFilter(req.Roles)
			return err
		},
		Handler: func(ctx context.Context, req *projectUsersReq) (*projectUsersRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			roles, _ := roleFilter(req.Roles)
			projectID := strings.TrimSpace(req.ProjectID)
			users, err := h.svc.ListProjectUsers(ctx, actor, projectID, req.IncludeGroupMembers == "true", roles)
			if err != nil {
				return nil, err
			}
			res := &projectUsersRes{Users: make([]projectUser, 0, len(users))}
			for _, u := range users {
				res.Users = append(res.Users, toProjectUser(projectID, u))
			}
			return res, nil
		},
	})
}

func toProjectUser(projectID string, u service.ProjectUser) projectUser {
	roles := make([]projectUserRole, 0, len(u.Roles))
	for _, r := range u.Roles {
		roles = append(roles, projectUserRole(r))
	}
	return projectUser{
		ID: u.ID, UserID: u.UserID, ProjectID: projectID, IsGroupMember: u.IsGroupMember,
		User: projectUserIdentity{
			Email: u.Email, Username: u.Username, FirstName: u.FirstName, LastName: u.LastName, ID: u.UserID,
			IsOrgMembershipActive: u.OrgMembershipActive, IsOrgMembershipPending: u.OrgMembershipPending,
		},
		Project: projectUserProject{Name: u.ProjectName, ID: projectID},
		Roles:   roles,
	}
}

// Package handler exposes PAM memberships: the product under /api/v1/pam/memberships and folder and account
// members under /api/v1/pam/folders and /api/v1/pam/accounts. Every route runs in the org's PAM project.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-membership-router.ts.
package handler

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/domain/pam/membership/service"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Projects resolves the org's PAM project, creating it on first use.
type Projects interface {
	Resolve(ctx context.Context, orgID uuid.UUID) (string, error)
}

type Handler struct {
	svc      *service.Service
	projects Projects
}

func New(svc *service.Service, projects Projects) *Handler {
	return &Handler{svc: svc, projects: projects}
}

var tags = []string{"PAM Memberships"}

func (h *Handler) actorAndProject(ctx context.Context) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	projectID, err := h.projects.Resolve(ctx, actor.OrgID)
	if err != nil {
		return nil, "", err
	}
	return actor, projectID, nil
}

type member struct {
	MembershipID uuid.UUID  `json:"membershipId"`
	UserID       *uuid.UUID `json:"userId"`
	IdentityID   *uuid.UUID `json:"identityId"`
	GroupID      *uuid.UUID `json:"groupId"`
	Email        *string    `json:"email" doc:"The user's email. Null for group and identity members."`
	Username     *string    `json:"username" doc:"The user's username, which adding members by email matches against. Null for group and identity members."`
	Role         string     `json:"role"`
	IsActive     bool       `json:"isActive"`
	ExpiresAt    *time.Time `json:"expiresAt"`
	CreatedAt    time.Time  `json:"createdAt"`
}

type membersRes struct {
	Members []member `json:"members"`
}

// membersOfKind keeps the members of one kind, as each list route returns only its own.
func membersOfKind(all []models.Member, kind models.Kind, defaultRole string) *membersRes {
	out := []member{}
	for _, m := range all {
		if m.Subject.Kind == kind {
			out = append(out, toMember(m, defaultRole))
		}
	}
	return &membersRes{Members: out}
}

func toMember(m models.Member, defaultRole string) member {
	return member{
		MembershipID: m.ID, UserID: m.Subject.UserID(), IdentityID: m.Subject.IdentityID(), GroupID: m.Subject.GroupID(),
		Email: m.Email, Username: m.Username, Role: m.Role(defaultRole), IsActive: m.IsActive,
		ExpiresAt: m.ExpiresAt(), CreatedAt: m.CreatedAt,
	}
}

// memberResult is a created, changed or removed membership; each route returns only its schema's keys.
type memberResult struct {
	MembershipID uuid.UUID  `json:"membershipId"`
	UserID       *uuid.UUID `json:"userId,omitempty"`
	IdentityID   *uuid.UUID `json:"identityId,omitempty"`
	GroupID      *uuid.UUID `json:"groupId,omitempty"`
	Role         string     `json:"role,omitempty"`
	CreatedAt    *time.Time `json:"createdAt,omitempty"`
	FolderID     *uuid.UUID `json:"folderId,omitempty"`
	AccountID    *uuid.UUID `json:"accountId,omitempty"`
}

func added(r *service.Result) *memberResult {
	created := r.CreatedAt
	return &memberResult{MembershipID: r.MembershipID, UserID: r.Subject.UserID(), IdentityID: r.Subject.IdentityID(),
		GroupID: r.Subject.GroupID(), Role: r.Role, CreatedAt: &created}
}

func updated(r *service.Result) *memberResult {
	return &memberResult{MembershipID: r.MembershipID, UserID: r.Subject.UserID(), IdentityID: r.Subject.IdentityID(),
		GroupID: r.Subject.GroupID(), Role: r.Role}
}

func removed(r *service.Result) *memberResult {
	return &memberResult{MembershipID: r.MembershipID, UserID: r.Subject.UserID(), IdentityID: r.Subject.IdentityID(),
		GroupID: r.Subject.GroupID()}
}

func (m *memberResult) inFolder(id uuid.UUID) *memberResult  { m.FolderID = &id; return m }
func (m *memberResult) inAccount(id uuid.UUID) *memberResult { m.AccountID = &id; return m }

func validateProductRole(role string) error {
	if _, err := permmodels.ParseProductRole(role); err != nil {
		return errutil.Issues(errutil.InvalidEnum(productRoleNames(), role, "role"))
	}
	return nil
}

func validateResourceRole(role string) error {
	if _, err := permmodels.ParseResourceRole(role); err != nil {
		return errutil.Issues(errutil.InvalidEnum(resourceRoleNames(), role, "role"))
	}
	return nil
}

func productRoleNames() []string {
	names := make([]string, len(permmodels.ProductRoles))
	for i, r := range permmodels.ProductRoles {
		names[i] = string(r)
	}
	return names
}

func resourceRoleNames() []string {
	names := make([]string, len(permmodels.ResourceRoles))
	for i, r := range permmodels.ResourceRoles {
		names[i] = string(r)
	}
	return names
}

type productRoleBody struct {
	Role string `json:"role" validate:"required" enum:"admin,member" doc:"The role to assign"`
}

type resourceRoleBody struct {
	Role string `json:"role" validate:"required" enum:"admin,operator,connector,auditor" doc:"The role to assign"`
}

type resourceAddBody struct {
	Role   string  `json:"role" validate:"required" enum:"admin,operator,connector,auditor" doc:"The role to assign"`
	Expiry *string `json:"expiry" validate:"omitempty,max=32" doc:"Relative duration for temporary access (e.g. '1h', '7d'). Null for permanent."`
}

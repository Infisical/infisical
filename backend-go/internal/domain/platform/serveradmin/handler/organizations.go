package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	orghandler "github.com/infisical/api/internal/domain/platform/organizations/handler"
	orgmodels "github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type OrgAdministration interface {
	ListForInstanceAdmin(ctx context.Context, q orgmodels.InstanceAdminOrganizationsQuery) (orgmodels.InstanceAdminOrganizationPage, error)
	DeleteOrganizationAsInstanceAdmin(ctx context.Context, id uuid.UUID) (*orgmodels.View, error)
	JoinAsInstanceAdmin(ctx context.Context, orgID, userID uuid.UUID) (*orgmodels.Membership, error)
}

type OrganizationsHandler struct{ orgs OrgAdministration }

func NewOrganizations(orgs OrgAdministration) *OrganizationsHandler {
	return &OrganizationsHandler{orgs: orgs}
}

type listOrganizationsReq struct {
	SearchTerm string `query:"searchTerm"`
	Offset     int    `query:"offset" default:"0"`
	Limit      int    `query:"limit" default:"20" validate:"max=100"`
}

type adminOrgMemberUser struct {
	ID        uuid.UUID `json:"id"`
	Email     *string   `json:"email"`
	Username  string    `json:"username"`
	FirstName *string   `json:"firstName"`
	LastName  *string   `json:"lastName"`
}

type adminOrgMember struct {
	User         adminOrgMemberUser `json:"user"`
	MembershipID uuid.UUID          `json:"membershipId"`
	Role         string             `json:"role"`
	RoleID       *uuid.UUID         `json:"roleId"`
	Status       *string            `json:"status"`
}

type adminOrgProject struct {
	Name      string    `json:"name"`
	ID        uuid.UUID `json:"id"`
	Slug      string    `json:"slug"`
	CreatedAt time.Time `json:"createdAt"`
}

type adminOrganization struct {
	createdOrganization
	Members  []adminOrgMember  `json:"members"`
	Projects []adminOrgProject `json:"projects"`
}

type listOrganizationsRes struct {
	Organizations []adminOrganization `json:"organizations"`
	Total         int                 `json:"total"`
}

type organizationIDReq struct {
	OrganizationID string `path:"organizationId"`
}

type deleteOrganizationRes struct {
	Organization orghandler.Organization `json:"organization"`
}

type orgMembership struct {
	ID                  uuid.UUID  `json:"id"`
	Role                string     `json:"role"`
	Status              string     `json:"status"`
	InviteEmail         *string    `json:"inviteEmail"`
	CreatedAt           time.Time  `json:"createdAt"`
	UpdatedAt           time.Time  `json:"updatedAt"`
	OrgID               uuid.UUID  `json:"orgId"`
	IsActive            bool       `json:"isActive"`
	LastInvitedAt       *time.Time `json:"lastInvitedAt"`
	LastLoginAuthMethod *string    `json:"lastLoginAuthMethod"`
	LastLoginTime       *time.Time `json:"lastLoginTime"`
}

type orgMembershipRes struct {
	OrganizationMembership orgMembership `json:"organizationMembership"`
}

func (h *OrganizationsHandler) Register(r *route.Router) {
	route.Register(r, route.Route[listOrganizationsReq, listOrganizationsRes]{
		Method: http.MethodGet, Path: "/organization-management/organizations", OperationID: "listAdminOrganizations",
		RateLimit: route.ReadLimit, Auth: adminConsoleAuth, Handler: h.list,
	})
	route.Register(r, route.Route[organizationIDReq, deleteOrganizationRes]{
		Method: http.MethodDelete, Path: "/organization-management/organizations/{organizationId}", OperationID: "deleteAdminOrganization",
		RateLimit: route.WriteLimit, Auth: adminConsoleAuth, Handler: h.delete,
	})
	route.Register(r, route.Route[organizationIDReq, orgMembershipRes]{
		Method: http.MethodPost, Path: "/organization-management/organizations/{organizationId}/access", OperationID: "joinAdminOrganization",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT), Handler: h.join,
	})
}

func (h *OrganizationsHandler) list(ctx context.Context, req *listOrganizationsReq) (*listOrganizationsRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	page, err := h.orgs.ListForInstanceAdmin(ctx, orgmodels.InstanceAdminOrganizationsQuery{Search: req.SearchTerm, Offset: req.Offset, Limit: req.Limit})
	if err != nil {
		return nil, err
	}
	res := &listOrganizationsRes{Organizations: make([]adminOrganization, len(page.Organizations)), Total: page.Total}
	for i, org := range page.Organizations {
		listed := adminOrganization{
			createdOrganization: createdOrganization{
				Organization: orghandler.ToOrganization(org.View), CreatedByUserID: org.Record.CreatedByUserID,
				OrgWideSecretValueTrackingEnabled: org.Record.OrgWideSecretValueTrackingEnabled,
				KmsEncryptedDataKey:               org.Record.KmsEncryptedDataKey, GoogleSsoAuthLastUsed: org.Record.GoogleSsoAuthLastUsed,
				DefaultCertManagerProjectID: org.Record.DefaultCertManagerProjectID, AIConnectionID: org.Record.AIConnectionID,
				AIModel: org.Record.AIModel,
			},
			Members:  make([]adminOrgMember, len(org.Members)),
			Projects: make([]adminOrgProject, len(org.Projects)),
		}
		for j, m := range org.Members {
			listed.Members[j] = adminOrgMember{
				User:         adminOrgMemberUser{ID: m.UserID, Email: m.Email, Username: m.Username, FirstName: m.FirstName, LastName: m.LastName},
				MembershipID: m.MembershipID, Role: m.Role, RoleID: m.RoleID, Status: m.Status,
			}
		}
		for j, p := range org.Projects {
			listed.Projects[j] = adminOrgProject{Name: p.Name, ID: p.ID, Slug: p.Slug, CreatedAt: p.CreatedAt}
		}
		res.Organizations[i] = listed
	}
	return res, nil
}

func parseOrganizationID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, errutil.NotFound("Organization with ID '%s' not found", raw)
	}
	return id, nil
}

func (h *OrganizationsHandler) delete(ctx context.Context, req *organizationIDReq) (*deleteOrganizationRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	id, err := parseOrganizationID(req.OrganizationID)
	if err != nil {
		return nil, err
	}
	view, err := h.orgs.DeleteOrganizationAsInstanceAdmin(ctx, id)
	if err != nil {
		return nil, err
	}
	return &deleteOrganizationRes{Organization: orghandler.ToOrganization(*view)}, nil
}

func (h *OrganizationsHandler) join(ctx context.Context, req *organizationIDReq) (*orgMembershipRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(req.OrganizationID)
	if err != nil {
		return nil, errutil.NotFound("Could not organization with ID \"%s\"", req.OrganizationID)
	}
	m, err := h.orgs.JoinAsInstanceAdmin(ctx, id, actor.ActorID)
	if err != nil {
		return nil, err
	}
	return &orgMembershipRes{OrganizationMembership: orgMembership{
		ID: m.ID, Role: m.Role, Status: m.Status, InviteEmail: m.InviteEmail, CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
		OrgID: id, IsActive: m.IsActive, LastInvitedAt: m.LastInvitedAt, LastLoginAuthMethod: m.LastLoginAuthMethod, LastLoginTime: m.LastLoginTime,
	}}, nil
}

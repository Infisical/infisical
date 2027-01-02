// Package handler serves the organization routes: the organization of the request, the
// organizations a user belongs to and the privilege system upgrade.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// SsoMethods gives each organization's active SSO method (saml, oidc or ldap); organizations with
// none are left out (User Federation).
type SsoMethods interface {
	FindOrgAuthMethods(ctx context.Context, orgIDs []uuid.UUID) (map[uuid.UUID]string, error)
}

// Projects finds the organization's newest PAM project, nil when it has none (Projects).
type Projects interface {
	FindNewestPamProjectID(ctx context.Context, orgID uuid.UUID) (*string, error)
}

// AuditLogSettings caches whether the organization is on the new privilege system, so an upgrade
// has to invalidate it: denials are only recorded on the new privilege system.
type AuditLogSettings interface {
	InvalidateOrg(ctx context.Context, orgID string)
}

type Deps struct {
	Service          *service.Service
	SsoMethods       SsoMethods
	Projects         Projects
	AuditLogSettings AuditLogSettings
	Audit            LifecycleAudit
	CreatedEvents    CreatedEvents
	SecureCookies    bool
	IsCloud          bool
	SiteURL          string
}

type Handler struct {
	deps Deps
}

func New(deps Deps) *Handler { return &Handler{deps: deps} }

type organization struct {
	ID                                    uuid.UUID       `json:"id"`
	Name                                  string          `json:"name"`
	CustomerID                            *string         `json:"customerId"`
	Slug                                  string          `json:"slug"`
	CreatedAt                             time.Time       `json:"createdAt"`
	UpdatedAt                             time.Time       `json:"updatedAt"`
	AuthEnforced                          *bool           `json:"authEnforced"`
	GoogleSsoAuthEnforced                 bool            `json:"googleSsoAuthEnforced"`
	ScimEnabled                           *bool           `json:"scimEnabled"`
	KmsDefaultKeyID                       *uuid.UUID      `json:"kmsDefaultKeyId"`
	DefaultMembershipRole                 string          `json:"defaultMembershipRole"`
	EnforceMfa                            bool            `json:"enforceMfa"`
	AllowedMfaMethods                     []string        `json:"allowedMfaMethods"`
	SsoMfaTrust                           string          `json:"ssoMfaTrust"`
	TrustSsoEmails                        bool            `json:"trustSsoEmails"`
	AllowSecretSharingOutsideOrganization *bool           `json:"allowSecretSharingOutsideOrganization"`
	ShouldUseNewPrivilegeSystem           bool            `json:"shouldUseNewPrivilegeSystem"`
	PrivilegeUpgradeInitiatedByUsername   *string         `json:"privilegeUpgradeInitiatedByUsername"`
	PrivilegeUpgradeInitiatedAt           *time.Time      `json:"privilegeUpgradeInitiatedAt"`
	BypassOrgAuthEnabled                  bool            `json:"bypassOrgAuthEnabled"`
	UserTokenExpiration                   *string         `json:"userTokenExpiration"`
	SecretsProductEnabled                 *bool           `json:"secretsProductEnabled"`
	PkiProductEnabled                     *bool           `json:"pkiProductEnabled"`
	KmsProductEnabled                     *bool           `json:"kmsProductEnabled"`
	ScannerProductEnabled                 *bool           `json:"scannerProductEnabled"`
	ShareSecretsProductEnabled            *bool           `json:"shareSecretsProductEnabled"`
	MaxSharedSecretLifetime               *int            `json:"maxSharedSecretLifetime"`
	MaxSharedSecretViewLimit              *int            `json:"maxSharedSecretViewLimit"`
	BlockDuplicateSecretSyncDestinations  bool            `json:"blockDuplicateSecretSyncDestinations"`
	AllowCrossProjectSecretSharing        bool            `json:"allowCrossProjectSecretSharing"`
	RequireGatewayPools                   bool            `json:"requireGatewayPools"`
	McpEnabled                            bool            `json:"mcpEnabled"`
	RootOrgID                             *uuid.UUID      `json:"rootOrgId"`
	ParentOrgID                           *uuid.UUID      `json:"parentOrgId"`
	SecretShareBrandConfig                json.RawMessage `json:"secretShareBrandConfig"`
}

// Organization is the OrganizationsSchema wire shape, for routes outside this domain that return one.
type Organization = organization

func ToOrganization(view models.View) Organization { return toOrganization(view) }

func toOrganization(view models.View) organization {
	org := organization(view)
	if org.SecretShareBrandConfig == nil {
		org.SecretShareBrandConfig = json.RawMessage("null")
	}
	return org
}

type listedOrganization struct {
	organization
	OrgAuthMethod string    `json:"orgAuthMethod"`
	UserRole      string    `json:"userRole"`
	UserJoinedAt  time.Time `json:"userJoinedAt"`
}

type listRes struct {
	Organizations []listedOrganization `json:"organizations"`
}

type subOrganization struct {
	ID           uuid.UUID `json:"id"`
	Name         string    `json:"name"`
	Slug         string    `json:"slug"`
	UserJoinedAt time.Time `json:"userJoinedAt"`
}

type organizationWithSubOrgs struct {
	organization
	OrgAuthMethod    string            `json:"orgAuthMethod"`
	UserJoinedAt     time.Time         `json:"userJoinedAt"`
	SubOrganizations []subOrganization `json:"subOrganizations"`
}

type listWithSubOrgsRes struct {
	Organizations []organizationWithSubOrgs `json:"organizations"`
}

type getReq struct {
	OrganizationID string `path:"organizationId"`
}

type organizationWithPamProject struct {
	organization
	PamProjectID *string `json:"pamProjectId"`
}

type getRes struct {
	Organization organizationWithPamProject `json:"organization"`
}

type organizationRes struct {
	Organization organization `json:"organization"`
}

type userOrganizationsRes struct {
	Organizations []organization `json:"organizations"`
}

// Register mounts the routes of /api/v1/organization.
func (h *Handler) Register(r *route.Router) {
	h.registerUpdate(r)
	h.RegisterLifecycle(r, true)
	route.Register(r, route.Route[route.Empty, listRes]{
		Method:      http.MethodGet,
		Path:        "/",
		OperationID: "listOrganizations",
		RateLimit:   route.ReadLimit,
		// No OAuth: there is no organization to narrow by, so a token issued for one organization
		// would list all the user's organizations.
		Auth: route.AuthNoOrg(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			organizations, err := h.deps.Service.ListUserOrganizations(ctx, actor.ActorID)
			if err != nil {
				return nil, err
			}
			orgIDs := make([]uuid.UUID, len(organizations))
			for i := range organizations {
				orgIDs[i] = organizations[i].ID
			}
			authMethods, err := h.deps.SsoMethods.FindOrgAuthMethods(ctx, orgIDs)
			if err != nil {
				return nil, err
			}
			res := &listRes{Organizations: make([]listedOrganization, len(organizations))}
			for i, org := range organizations {
				res.Organizations[i] = listedOrganization{
					organization: toOrganization(org.View), OrgAuthMethod: authMethods[org.ID],
					UserRole: org.UserRole, UserJoinedAt: org.UserJoinedAt,
				}
			}
			return res, nil
		},
	})

	listWithSubOrgsAuth := route.AuthNoOrg(auth.AuthModeJWT)
	listWithSubOrgsAuth.SkipOrgBlocklistCheck = true
	route.Register(r, route.Route[route.Empty, listWithSubOrgsRes]{
		Method:      http.MethodGet,
		Path:        "/accessible-with-sub-orgs",
		OperationID: "listAccessibleOrganizationsWithSubOrgs",
		RateLimit:   route.ReadLimit,
		Auth:        listWithSubOrgsAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*listWithSubOrgsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			organizations, err := h.deps.Service.ListUserOrganizationsWithSubOrgs(ctx, actor.ActorID)
			if err != nil {
				return nil, err
			}
			orgIDs := make([]uuid.UUID, len(organizations))
			for i := range organizations {
				orgIDs[i] = organizations[i].ID
			}
			authMethods, err := h.deps.SsoMethods.FindOrgAuthMethods(ctx, orgIDs)
			if err != nil {
				return nil, err
			}
			res := &listWithSubOrgsRes{Organizations: make([]organizationWithSubOrgs, len(organizations))}
			for i, org := range organizations {
				subOrgs := make([]subOrganization, len(org.SubOrganizations))
				for j, subOrg := range org.SubOrganizations {
					subOrgs[j] = subOrganization(subOrg)
				}
				res.Organizations[i] = organizationWithSubOrgs{
					organization: toOrganization(org.View), OrgAuthMethod: authMethods[org.ID],
					UserJoinedAt: org.UserJoinedAt, SubOrganizations: subOrgs,
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[getReq, getRes]{
		Method:      http.MethodGet,
		Path:        "/{organizationId}",
		OperationID: "getOrganizationById",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *getReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			// An id that is not a uuid names no organization the token can be scoped to, so it gets the
			// refusal another organization's id gets.
			orgID, err := uuid.Parse(req.OrganizationID)
			if err != nil {
				return nil, errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
			}
			view, err := h.deps.Service.GetOrganization(ctx, actor, orgID)
			if err != nil {
				return nil, err
			}
			pamProjectID, err := h.deps.Projects.FindNewestPamProjectID(ctx, view.ID)
			if err != nil {
				return nil, err
			}
			return &getRes{Organization: organizationWithPamProject{organization: toOrganization(*view), PamProjectID: pamProjectID}}, nil
		},
	})
}

// RegisterV2 mounts the routes of /api/v2/organizations.
func (h *Handler) RegisterV2(r *route.Router) {
	h.RegisterLifecycle(r, false)
	route.Register(r, route.Route[route.Empty, organizationRes]{
		Method:      http.MethodPost,
		Path:        "/privilege-system-upgrade",
		OperationID: "upgradePrivilegeSystem",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*organizationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.deps.Service.UpgradePrivilegeSystem(ctx, actor, actor.OrgID)
			if err != nil {
				return nil, err
			}
			h.deps.AuditLogSettings.InvalidateOrg(ctx, actor.OrgID.String())
			return &organizationRes{Organization: toOrganization(*view)}, nil
		},
	})
}

// RegisterUsers mounts the routes of /api/v2/users.
func (h *Handler) RegisterUsers(r *route.Router) {
	route.Register(r, route.Route[route.Empty, userOrganizationsRes]{
		Method:      http.MethodGet,
		Path:        "/me/organizations",
		OperationID: "listUserOrganizations",
		Description: "Return organizations that current user is part of",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey),
		Handler: func(ctx context.Context, _ *route.Empty) (*userOrganizationsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			organizations, err := h.deps.Service.ListUserOrganizations(ctx, actor.ActorID)
			if err != nil {
				return nil, err
			}
			res := &userOrganizationsRes{Organizations: make([]organization, len(organizations))}
			for i, org := range organizations {
				res.Organizations[i] = toOrganization(org.View)
			}
			return res, nil
		},
	})
}

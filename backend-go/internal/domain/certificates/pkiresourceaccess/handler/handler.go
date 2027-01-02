// Package handler mounts /api/v1/cert-manager/resource-access: who holds Admin or Operator access on a
// certificate authority, certificate policy or certificate profile.
// Spec: backend/src/server/routes/v1/pki-resource-access-router.ts.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Recorder interface {
	Audit(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event)
}

type Handler struct {
	svc      *service.Service
	recorder Recorder
	// injectProject picks the Certificate Manager project the request acts on.
	injectProject func(http.Handler) http.Handler
}

func New(svc *service.Service, recorder Recorder, injectProject func(http.Handler) http.Handler) *Handler {
	return &Handler{svc: svc, recorder: recorder, injectProject: injectProject}
}

var tags = []string{"PKI Certificate Authorities"}

type grantWire struct {
	ID        uuid.UUID `json:"id"`
	ActorType string    `json:"actorType"`
	ActorID   uuid.UUID `json:"actorId"`
	Role      string    `json:"role"`
	Details   any       `json:"details"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type userDetailsWire struct {
	Name     *string `json:"name"`
	Email    *string `json:"email"`
	Username *string `json:"username"`
}

type identityDetailsWire struct {
	Name       string  `json:"name"`
	AuthMethod *string `json:"authMethod"`
}

type groupDetailsWire struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

func detailsWire(d *models.Details) any {
	if d == nil {
		return nil
	}
	name := ""
	if d.Name != nil {
		name = *d.Name
	}
	switch d.Kind {
	case models.MemberUser:
		return userDetailsWire{Name: d.Name, Email: d.Email, Username: d.Username}
	case models.MemberIdentity:
		return identityDetailsWire{Name: name, AuthMethod: d.AuthMethod}
	case models.MemberGroup:
	}
	return groupDetailsWire{Name: name, Slug: d.Slug}
}

func toGrantWire(g service.Grant) grantWire {
	m := g.Membership
	return grantWire{
		ID: m.ID, ActorType: string(m.Kind), ActorID: m.ActorID, Role: string(g.Role),
		Details: detailsWire(g.Details), CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
	}
}

type rosterGrantWire struct {
	grantWire
	CountsAsAdmin bool `json:"countsAsAdmin"`
}

type capabilitiesWire struct {
	CanRead         bool `json:"canRead"`
	CanEdit         bool `json:"canEdit"`
	CanDelete       bool `json:"canDelete"`
	CanManageAccess bool `json:"canManageAccess"`
	IsProjectAdmin  bool `json:"isProjectAdmin"`
}

type myRolesReq struct {
	ResourceType string `query:"resourceType" validate:"required,oneof=certificate-authority certificate-policy certificate-profile" enum:"certificate-authority,certificate-policy,certificate-profile" doc:"The PKI resource type to list roles for."`
}

type myRolesRes struct {
	IsProjectAdmin    bool              `json:"isProjectAdmin"`
	RolesByResourceID map[string]string `json:"rolesByResourceId"`
}

type resourceReq struct {
	ResourceType string `path:"resourceType" validate:"required,oneof=certificate-authority certificate-policy certificate-profile" enum:"certificate-authority,certificate-policy,certificate-profile" doc:"The PKI resource type."`
	ResourceID   string `path:"resourceId" validate:"uuid" doc:"The ID of the PKI resource."`
}

type rosterRes struct {
	AdminCount         int               `json:"adminCount"`
	CallerCapabilities capabilitiesWire  `json:"callerCapabilities"`
	Grants             []rosterGrantWire `json:"grants"`
}

type grantReq struct {
	ResourceType string `path:"resourceType" validate:"required,oneof=certificate-authority certificate-policy certificate-profile" enum:"certificate-authority,certificate-policy,certificate-profile" doc:"The PKI resource type."`
	ResourceID   string `path:"resourceId" validate:"uuid" doc:"The ID of the PKI resource."`
	Body         struct {
		ActorType string `json:"actorType" validate:"required,oneof=user identity group" enum:"user,identity,group" doc:"Whether the grantee is a user, machine identity, or group."`
		ActorID   string `json:"actorId" validate:"required,uuid" doc:"The ID of the user, machine identity, or group."`
		Role      string `json:"role" validate:"required,oneof=admin operator" enum:"admin,operator" doc:"The role to grant: 'admin' or 'operator'."`
	}
}

type grantRes struct {
	Grant grantWire `json:"grant"`
}

type membershipReq struct {
	ResourceType string `path:"resourceType" validate:"required,oneof=certificate-authority certificate-policy certificate-profile" enum:"certificate-authority,certificate-policy,certificate-profile" doc:"The PKI resource type."`
	ResourceID   string `path:"resourceId" validate:"uuid" doc:"The ID of the PKI resource."`
	MembershipID string `path:"membershipId" validate:"uuid" doc:"The ID of the access grant."`
}

type updateReq struct {
	ResourceType string `path:"resourceType" validate:"required,oneof=certificate-authority certificate-policy certificate-profile" enum:"certificate-authority,certificate-policy,certificate-profile" doc:"The PKI resource type."`
	ResourceID   string `path:"resourceId" validate:"uuid" doc:"The ID of the PKI resource."`
	MembershipID string `path:"membershipId" validate:"uuid" doc:"The ID of the access grant."`
	Body         struct {
		Role string `json:"role" validate:"required,oneof=admin operator" enum:"admin,operator" doc:"The updated role: 'admin' or 'operator'."`
	}
}

func jwtOrIdentity() route.AuthSpec {
	return route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
}

// scope reads the actor and the resource the request names; validation has already checked both path values.
func scope(ctx context.Context, resourceType, resourceID string) (*auth.Identity, models.Scope, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, models.Scope{}, err
	}
	t, _ := models.ParseResourceType(resourceType)
	return actor, service.ResourceScope(actor, projectid.CertManager(ctx), t, resourceID), nil
}

func (h *Handler) Register(r *route.Router) {
	mw := []func(http.Handler) http.Handler{h.injectProject}

	route.Register(r, route.Route[myRolesReq, myRolesRes]{
		Method: http.MethodGet, Path: "/me", OperationID: "listMyPkiResourceRoles", Tags: tags,
		Description: "List the caller's Admin/Operator roles across CAs, certificate policies, or certificate profiles.",
		RateLimit:   route.ReadLimit, Auth: jwtOrIdentity(), Middleware: mw,
		Handler: func(ctx context.Context, req *myRolesReq) (*myRolesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			t, _ := models.ParseResourceType(req.ResourceType)
			roles, err := h.svc.ListMyRoles(ctx, actor, projectid.CertManager(ctx), t)
			if err != nil {
				return nil, err
			}
			res := &myRolesRes{IsProjectAdmin: roles.IsProjectAdmin, RolesByResourceID: map[string]string{}}
			for id, role := range roles.RolesByResourceID {
				res.RolesByResourceID[id] = string(role)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[resourceReq, rosterRes]{
		Method: http.MethodGet, Path: "/{resourceType}/{resourceId}", OperationID: "listPkiResourceAccess", Tags: tags,
		Description: "List access roles and caller capabilities for a PKI CA, certificate policy, or certificate profile.",
		RateLimit:   route.ReadLimit, Auth: jwtOrIdentity(), Middleware: mw,
		Handler: func(ctx context.Context, req *resourceReq) (*rosterRes, error) {
			actor, sc, err := scope(ctx, req.ResourceType, req.ResourceID)
			if err != nil {
				return nil, err
			}
			roster, err := h.svc.ListAccess(ctx, actor, sc)
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, sc.ProjectID, auditlog.Event{Type: auditlog.EventTypeListPkiResourceAccess, Metadata: auditlog.ListPkiResourceAccessEventMetadata{
				ResourceType: string(sc.ResourceType), ResourceID: sc.ResourceID, ResourceName: roster.ResourceName,
			}})
			caps := roster.Capabilities
			res := &rosterRes{
				AdminCount: roster.AdminCount,
				CallerCapabilities: capabilitiesWire{
					CanRead: caps.CanRead, CanEdit: caps.CanEdit, CanDelete: caps.CanDelete,
					CanManageAccess: caps.CanManageAccess, IsProjectAdmin: caps.IsProjectAdmin,
				},
				Grants: make([]rosterGrantWire, 0, len(roster.Grants)),
			}
			for _, g := range roster.Grants {
				res.Grants = append(res.Grants, rosterGrantWire{grantWire: toGrantWire(g), CountsAsAdmin: g.CountsAsAdmin})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[grantReq, grantRes]{
		Method: http.MethodPost, Path: "/{resourceType}/{resourceId}", OperationID: "grantPkiResourceAccess", Tags: tags,
		Description: "Grant Admin or Operator access on a PKI CA, certificate policy, or certificate profile.",
		RateLimit:   route.WriteLimit, Auth: jwtOrIdentity(), Middleware: mw, Status: http.StatusCreated,
		Handler: func(ctx context.Context, req *grantReq) (*grantRes, error) {
			actor, sc, err := scope(ctx, req.ResourceType, req.ResourceID)
			if err != nil {
				return nil, err
			}
			kind, _ := models.ParseMemberKind(req.Body.ActorType)
			role, _ := models.ParseRole(req.Body.Role)
			change, err := h.svc.GrantAccess(ctx, actor, sc, service.GrantInput{Kind: kind, ActorID: uuid.MustParse(req.Body.ActorID), Role: role})
			if err != nil {
				return nil, err
			}
			g := change.Grant
			h.recorder.Audit(ctx, actor, sc.ProjectID, auditlog.Event{Type: auditlog.EventTypeGrantPkiResourceAccess, Metadata: auditlog.GrantPkiResourceAccessEventMetadata{
				ResourceType: string(sc.ResourceType), ResourceID: sc.ResourceID, ResourceName: change.ResourceName,
				MembershipID: g.Membership.ID.String(), TargetType: string(g.Membership.Kind), TargetID: g.Membership.ActorID.String(),
				TargetLabel: g.TargetLabel(), Role: string(g.Role),
			}})
			return &grantRes{Grant: toGrantWire(g)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, grantRes]{
		Method: http.MethodPatch, Path: "/{resourceType}/{resourceId}/{membershipId}", OperationID: "updatePkiResourceAccess", Tags: tags,
		Description: "Update an existing Admin or Operator role on a PKI CA, certificate policy, or certificate profile.",
		RateLimit:   route.WriteLimit, Auth: jwtOrIdentity(), Middleware: mw,
		Handler: func(ctx context.Context, req *updateReq) (*grantRes, error) {
			actor, sc, err := scope(ctx, req.ResourceType, req.ResourceID)
			if err != nil {
				return nil, err
			}
			role, _ := models.ParseRole(req.Body.Role)
			change, err := h.svc.UpdateAccess(ctx, actor, sc, uuid.MustParse(req.MembershipID), role)
			if err != nil {
				return nil, err
			}
			g := change.Grant
			h.recorder.Audit(ctx, actor, sc.ProjectID, auditlog.Event{Type: auditlog.EventTypeUpdatePkiResourceAccess, Metadata: auditlog.UpdatePkiResourceAccessEventMetadata{
				ResourceType: string(sc.ResourceType), ResourceID: sc.ResourceID, ResourceName: change.ResourceName,
				MembershipID: g.Membership.ID.String(), TargetType: string(g.Membership.Kind), TargetID: g.Membership.ActorID.String(),
				TargetLabel: g.TargetLabel(), Role: string(g.Role),
			}})
			return &grantRes{Grant: toGrantWire(g)}, nil
		},
	})

	route.Register(r, route.Route[membershipReq, route.Empty]{
		Method: http.MethodDelete, Path: "/{resourceType}/{resourceId}/{membershipId}", OperationID: "revokePkiResourceAccess", Tags: tags,
		Description: "Remove a direct Admin or Operator grant on a PKI resource. If the member has no remaining role through a group, they fall back to default Read access.",
		RateLimit:   route.WriteLimit, Auth: jwtOrIdentity(), Middleware: mw, Status: http.StatusNoContent,
		Handler: func(ctx context.Context, req *membershipReq) (*route.Empty, error) {
			actor, sc, err := scope(ctx, req.ResourceType, req.ResourceID)
			if err != nil {
				return nil, err
			}
			revoked, err := h.svc.RevokeAccess(ctx, actor, sc, uuid.MustParse(req.MembershipID))
			if err != nil {
				return nil, err
			}
			m := revoked.Membership
			h.recorder.Audit(ctx, actor, sc.ProjectID, auditlog.Event{Type: auditlog.EventTypeRevokePkiResourceAccess, Metadata: auditlog.RevokePkiResourceAccessEventMetadata{
				ResourceType: string(sc.ResourceType), ResourceID: sc.ResourceID, ResourceName: revoked.ResourceName,
				MembershipID: m.ID.String(), TargetType: string(m.Kind), TargetID: m.ActorID.String(), TargetLabel: revoked.TargetLabel,
			}})
			return &route.Empty{}, nil
		},
	})
}

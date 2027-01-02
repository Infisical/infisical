package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"

	auditlog "github.com/infisical/api/internal/platform/audit"
)

// IdentityHandler serves /api/v1/identities.
// Spec: backend/src/domains/platform/machine-identities/ce/router/identity-router.ts.
type IdentityHandler struct {
	identities *service.Identities
	audit      AuditRecorder
}

func NewIdentityHandler(identities *service.Identities, audit AuditRecorder) *IdentityHandler {
	return &IdentityHandler{identities: identities, audit: audit}
}

// Identity is the wire shape (IdentitiesSchema).
type Identity struct {
	ID                  string    `json:"id"`
	Name                string    `json:"name"`
	AuthMethod          *string   `json:"authMethod"`
	CreatedAt           time.Time `json:"createdAt"`
	UpdatedAt           time.Time `json:"updatedAt"`
	HasDeleteProtection bool      `json:"hasDeleteProtection"`
	OrgID               string    `json:"orgId"`
	ProjectID           *string   `json:"projectId"`
	IsDisabled          bool      `json:"isDisabled"`
}

func toIdentity(identity *models.Identity) Identity {
	r := identity.Record()
	return Identity{
		ID: r.ID, Name: r.Name, AuthMethod: r.AuthMethod, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		HasDeleteProtection: r.HasDeleteProtection, OrgID: r.OrgID, ProjectID: r.ProjectID, IsDisabled: r.IsDisabled,
	}
}

type (
	identityStatusReq struct {
		IdentityID string `path:"identityId" validate:"uuid" doc:"The ID of the machine identity to disable or enable."`
		Body       struct {
			IsDisabled *bool `json:"isDisabled" validate:"required" doc:"Whether the machine identity is disabled."`
		}
	}
	identityRes struct {
		Identity Identity `json:"identity"`
	}
	identityOrganization struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Slug string `json:"slug"`
	}
	identityDetailsRes struct {
		IdentityDetails struct {
			Organization identityOrganization `json:"organization"`
		} `json:"identityDetails"`
	}
)

// Register mounts the routes; the caller supplies the /api/v1/identities prefix.
func (h *IdentityHandler) Register(r *route.Router) {
	tags := []string{"Identities"}

	route.Register(r, route.Route[identityStatusReq, identityRes]{
		Method: http.MethodPatch, Path: "/{identityId}/status",
		OperationID: "updateMachineIdentityStatus", Tags: tags, Description: "Disable or enable a machine identity",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *identityStatusReq) (*identityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			identity, err := h.identities.SetDisabled(ctx, actor, strings.TrimSpace(req.IdentityID), *req.Body.IsDisabled)
			if err != nil {
				return nil, err
			}
			name, disabled := identity.Name(), identity.IsDisabled()
			h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type:     auditlog.EventTypeUpdateIdentity,
				Metadata: auditlog.UpdateIdentityEventMetadata{IdentityID: identity.ID(), Name: &name, IsDisabled: &disabled},
			}})
			return &identityRes{Identity: toIdentity(identity)}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, identityDetailsRes]{
		Method: http.MethodGet, Path: "/details",
		OperationID: "getMachineIdentityDetails", Tags: tags,
		Description: "Get details for the calling machine identity, including the organization it belongs to. Called with the identity's own access token.",
		RateLimit:   route.ReadLimit, Auth: route.AuthNoOrg(auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, _ *route.Empty) (*identityDetailsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			org, err := h.identities.RootOrg(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			if org == nil {
				// The TS response schema requires the organization, so a missing one fails serialization there.
				return nil, errutil.InternalServer("The identity has no root organization")
			}
			res := &identityDetailsRes{}
			res.IdentityDetails.Organization = identityOrganization{ID: org.ID, Name: org.Name, Slug: org.Slug}
			return res, nil
		},
	})
}

package handler

import (
	"context"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

// OrgIdentityHandler serves /api/v1/organization/identities: the identities the actor's org owns.
// Spec: backend/src/domains/platform/machine-identities/ce/router/org-identity-router.ts.
type OrgIdentityHandler struct {
	identities *service.Identities
	audit      AuditRecorder
}

func NewOrgIdentityHandler(identities *service.Identities, audit AuditRecorder) *OrgIdentityHandler {
	return &OrgIdentityHandler{identities: identities, audit: audit}
}

// ownedIdentity is sanitizedIdentitySchema. Each route fills the optional lists its TS handler returns.
type ownedIdentity struct {
	ID                  string    `json:"id"`
	Name                string    `json:"name"`
	OrgID               string    `json:"orgId"`
	ProjectID           *string   `json:"projectId"`
	CreatedAt           time.Time `json:"createdAt"`
	UpdatedAt           time.Time `json:"updatedAt"`
	HasDeleteProtection bool      `json:"hasDeleteProtection"`
	IsDisabled          bool      `json:"isDisabled"`
	// Pointers so an empty list is sent and an absent one is not.
	AuthMethods *[]string                `json:"authMethods,omitempty"`
	Metadata    *[]ownedIdentityMetadata `json:"metadata,omitempty"`
}

// ownedIdentityMetadata is identityMetadataResponseSchema: these routes leave the entry ID out.
type ownedIdentityMetadata struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

func toOwnedIdentity(identity *models.Identity) ownedIdentity {
	r := identity.Record()
	return ownedIdentity{
		ID: r.ID, Name: r.Name, OrgID: r.OrgID, ProjectID: r.ProjectID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		HasDeleteProtection: r.HasDeleteProtection, IsDisabled: r.IsDisabled,
	}
}

func (o ownedIdentity) withMetadata(entries []service.IdentityMetadata) ownedIdentity {
	metadata := make([]ownedIdentityMetadata, 0, len(entries))
	for _, entry := range entries {
		metadata = append(metadata, ownedIdentityMetadata{Key: entry.Key, Value: entry.Value})
	}
	o.Metadata = &metadata
	return o
}

func (o ownedIdentity) withAuthMethods(methods []auth.IdentityAuthMethod) ownedIdentity {
	names := make([]string, 0, len(methods))
	for _, method := range methods {
		names = append(names, string(method))
	}
	o.AuthMethods = &names
	return o
}

// validateIdentityName applies z.string().trim().min(1).max(255) and returns the trimmed name.
func validateIdentityName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", errutil.Invalid("String must contain at least 1 character(s)", "name")
	}
	if utf8.RuneCountInString(name) > 255 {
		return "", errutil.Invalid("String must contain at most 255 character(s)", "name")
	}
	return name, nil
}

type (
	createOwnedIdentityReq struct {
		Body struct {
			Name                *string         `json:"name" validate:"required" doc:"The name of the machine identity to create."`
			HasDeleteProtection bool            `json:"hasDeleteProtection" doc:"Prevents deletion of the machine identity when enabled."`
			IsDisabled          *bool           `json:"isDisabled" doc:"Whether the machine identity is disabled."`
			Metadata            []metadataInput `json:"metadata"`
		}
	}
	updateOwnedIdentityReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update."`
		Body       struct {
			Name                *string         `json:"name" doc:"The new name of the machine identity."`
			HasDeleteProtection *bool           `json:"hasDeleteProtection" doc:"Prevents deletion of the machine identity when enabled."`
			Metadata            []metadataInput `json:"metadata"`
		}
	}
	ownedIdentityReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity."`
	}
	listOwnedIdentitiesReq struct {
		Offset int    `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from."`
		Limit  int    `query:"limit" default:"20" validate:"min=1,max=1000" doc:"The number of machine identities to return."`
		Search string `query:"search" doc:"Filter machine identities by name."`
	}
	ownedIdentityRes struct {
		Identity ownedIdentity `json:"identity"`
	}
	listOwnedIdentitiesRes struct {
		Identities []ownedIdentity `json:"identities"`
		TotalCount int             `json:"totalCount"`
	}
)

// Register mounts the routes; the caller supplies the /api/v1/organization prefix.
func (h *OrgIdentityHandler) Register(r *route.Router) {
	tags := []string{"Identities"}
	users := route.Auth(auth.AuthModeJWT)
	usersAndApps := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)

	route.Register(r, route.Route[createOwnedIdentityReq, ownedIdentityRes]{
		Method: http.MethodPost, Path: "/identities",
		OperationID: "createOrganizationMachineIdentity", Tags: tags, Description: "Create an identity",
		RateLimit: route.WriteLimit, Auth: users,
		Validate: func(_ context.Context, req *createOwnedIdentityReq) error {
			name, err := validateIdentityName(*req.Body.Name)
			if err != nil {
				return err
			}
			if validate.ContainsLogUnsafeCharacters(name) {
				return errutil.Invalid(validate.LogUnsafeTextMessage, "name")
			}
			req.Body.Name = &name
			return nil
		},
		Handler: func(ctx context.Context, req *createOwnedIdentityReq) (*ownedIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			metadata, err := parseMetadata(req.Body.Metadata)
			if err != nil {
				return nil, err
			}
			in := service.CreateOwnedInput{Name: *req.Body.Name, HasDeleteProtection: req.Body.HasDeleteProtection, Metadata: metadata}
			if req.Body.IsDisabled != nil {
				in.IsDisabled = *req.Body.IsDisabled
			}
			created, err := h.identities.CreateOwned(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			event := auditlog.CreateIdentityEventMetadata{
				IdentityID: created.Identity.ID(), Name: in.Name, HasDeleteProtection: in.HasDeleteProtection, IsDisabled: req.Body.IsDisabled,
			}
			for _, entry := range metadata {
				event.Metadata = append(event.Metadata, auditlog.CreateIdentityEventMetadataMetadataItem{Key: entry.Key, Value: entry.Value})
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: auditlog.EventTypeCreateIdentity, Metadata: event}})
			identity := toOwnedIdentity(created.Identity).withAuthMethods(nil).withMetadata(created.Metadata)
			return &ownedIdentityRes{Identity: identity}, nil
		},
	})

	route.Register(r, route.Route[updateOwnedIdentityReq, ownedIdentityRes]{
		Method: http.MethodPatch, Path: "/identities/{identityId}",
		OperationID: "updateOrganizationMachineIdentity", Tags: tags, Description: "Update an identity",
		RateLimit: route.WriteLimit, Auth: users,
		Validate: func(_ context.Context, req *updateOwnedIdentityReq) error {
			if req.Body.Name == nil {
				return nil
			}
			name, err := validateIdentityName(*req.Body.Name)
			req.Body.Name = &name
			return err
		},
		Handler: func(ctx context.Context, req *updateOwnedIdentityReq) (*ownedIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.IdentityID)
			in := service.UpdateOwnedInput{Name: req.Body.Name, HasDeleteProtection: req.Body.HasDeleteProtection}
			event := auditlog.UpdateIdentityEventMetadata{IdentityID: identityID, Name: in.Name, HasDeleteProtection: in.HasDeleteProtection}
			if req.Body.Metadata != nil {
				if in.Metadata, err = parseMetadata(req.Body.Metadata); err != nil {
					return nil, err
				}
				for _, entry := range in.Metadata {
					event.Metadata = append(event.Metadata, auditlog.UpdateIdentityEventMetadataMetadataItem{Key: entry.Key, Value: entry.Value})
				}
			}
			updated, err := h.identities.UpdateOwned(ctx, actor, identityID, in)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: auditlog.EventTypeUpdateIdentity, Metadata: event}})
			return &ownedIdentityRes{Identity: toOwnedIdentity(updated.Identity).withMetadata(updated.Metadata)}, nil
		},
	})

	route.Register(r, route.Route[identityStatusReq, ownedIdentityRes]{
		Method: http.MethodPatch, Path: "/identities/{identityId}/status",
		OperationID: "updateOrganizationMachineIdentityStatus", Tags: tags, Description: "Disable or enable an identity",
		RateLimit: route.WriteLimit, Auth: users,
		Handler: func(ctx context.Context, req *identityStatusReq) (*ownedIdentityRes, error) {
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
			return &ownedIdentityRes{Identity: toOwnedIdentity(identity)}, nil
		},
	})

	route.Register(r, route.Route[ownedIdentityReq, ownedIdentityRes]{
		Method: http.MethodDelete, Path: "/identities/{identityId}",
		OperationID: "deleteOrganizationMachineIdentity", Tags: tags, Description: "Delete an identity",
		RateLimit: route.WriteLimit, Auth: users,
		Handler: func(ctx context.Context, req *ownedIdentityReq) (*ownedIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.IdentityID)
			identity, err := h.identities.DeleteOwned(ctx, actor, identityID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeDeleteIdentity, Metadata: auditlog.DeleteIdentityEventMetadata{IdentityID: identityID},
			}})
			return &ownedIdentityRes{Identity: toOwnedIdentity(identity)}, nil
		},
	})

	route.Register(r, route.Route[ownedIdentityReq, ownedIdentityRes]{
		Method: http.MethodGet, Path: "/identities/{identityId}",
		OperationID: "getOrganizationMachineIdentityById", Tags: tags, Description: "Get an identity by ID",
		RateLimit: route.ReadLimit, Auth: usersAndApps,
		Handler: func(ctx context.Context, req *ownedIdentityReq) (*ownedIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.identities.GetOwned(ctx, actor, strings.TrimSpace(req.IdentityID))
			if err != nil {
				return nil, err
			}
			identity := toOwnedIdentity(found.Identity).withAuthMethods(found.AuthMethods).withMetadata(found.Metadata)
			return &ownedIdentityRes{Identity: identity}, nil
		},
	})

	route.Register(r, route.Route[listOwnedIdentitiesReq, listOwnedIdentitiesRes]{
		Method: http.MethodGet, Path: "/identities",
		OperationID: "listOrganizationMachineIdentities", Tags: tags, Description: "List identities",
		RateLimit: route.ReadLimit, Auth: usersAndApps,
		Handler: func(ctx context.Context, req *listOwnedIdentitiesReq) (*listOwnedIdentitiesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, total, err := h.identities.ListOwned(ctx, actor, service.ListOwnedInput{
				Search: strings.TrimSpace(req.Search), Limit: req.Limit, Offset: req.Offset,
			})
			if err != nil {
				return nil, err
			}
			res := &listOwnedIdentitiesRes{Identities: make([]ownedIdentity, 0, len(found)), TotalCount: total}
			for _, details := range found {
				res.Identities = append(res.Identities, toOwnedIdentity(details.Identity).withMetadata(details.Metadata))
			}
			return res, nil
		},
	})
}

package handler

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"

	auditlog "github.com/infisical/api/internal/platform/audit"
)

// IdentityHandler serves /api/v1/identities.
// Spec: backend/src/domains/platform/machine-identities/ce/router/identity-router.ts.
type IdentityHandler struct {
	identities *service.Identities
	audit      AuditRecorder
	telemetry  Telemetry
}

func NewIdentityHandler(identities *service.Identities, audit AuditRecorder, telemetry Telemetry) *IdentityHandler {
	return &IdentityHandler{identities: identities, audit: audit, telemetry: telemetry}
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

// IdentityMetadata is a stored metadata entry on the wire.
type IdentityMetadata struct {
	ID    string `json:"id"`
	Key   string `json:"key"`
	Value string `json:"value"`
}

func toIdentityMetadata(entries []service.IdentityMetadata) []IdentityMetadata {
	out := make([]IdentityMetadata, 0, len(entries))
	for _, entry := range entries {
		out = append(out, IdentityMetadata{ID: entry.ID, Key: entry.Key, Value: entry.Value})
	}
	return out
}

type metadataInput struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// parseMetadata applies identityMetadataListInputSchema: trimmed, non-empty, bounded by the column widths in characters.
func parseMetadata(entries []metadataInput) ([]service.MetadataEntry, error) {
	if len(entries) > 50 {
		return nil, errutil.Invalid("A machine identity can have at most 50 metadata entries", "metadata")
	}
	out := make([]service.MetadataEntry, 0, len(entries))
	for i, entry := range entries {
		fields := []struct {
			name, text string
			max        int
		}{{"key", strings.TrimSpace(entry.Key), 255}, {"value", strings.TrimSpace(entry.Value), 1020}}
		for _, field := range fields {
			path := []any{"metadata", i, field.name}
			if field.text == "" {
				return nil, errutil.Invalid(fmt.Sprintf("Metadata %s cannot be empty", field.name), path...)
			}
			if utf8.RuneCountInString(field.text) > field.max {
				return nil, errutil.Invalid(fmt.Sprintf("Metadata %s cannot exceed %d characters", field.name, field.max), path...)
			}
		}
		out = append(out, service.MetadataEntry{Key: fields[0].text, Value: fields[1].text})
	}
	return out, nil
}

type (
	createIdentityReq struct {
		Body struct {
			Name                *string         `json:"name" validate:"required" doc:"The name of the machine identity to create."`
			OrganizationID      string          `json:"organizationId" validate:"required" doc:"The organization ID to which the machine identity belongs."`
			Role                *string         `json:"role" doc:"The role of the machine identity. Possible values are 'no-access', 'member', and 'admin'."`
			HasDeleteProtection bool            `json:"hasDeleteProtection" doc:"Prevents deletion of the machine identity when enabled."`
			IsDisabled          *bool           `json:"isDisabled" doc:"Whether the machine identity is disabled."`
			Metadata            []metadataInput `json:"metadata"`
		}
	}
	createdIdentity struct {
		Identity
		AuthMethods []string           `json:"authMethods"`
		Metadata    []IdentityMetadata `json:"metadata"`
	}
	createIdentityRes struct {
		Identity createdIdentity `json:"identity"`
	}
	updateIdentityReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update."`
		Body       struct {
			Name                *string         `json:"name" doc:"The new name of the machine identity."`
			Role                *string         `json:"role" doc:"The new role of the machine identity."`
			HasDeleteProtection *bool           `json:"hasDeleteProtection" doc:"Prevents deletion of the machine identity when enabled."`
			Metadata            []metadataInput `json:"metadata"`
		}
	}
	updatedIdentity struct {
		Identity
		Metadata []IdentityMetadata `json:"metadata"`
	}
	updateIdentityRes struct {
		Identity updatedIdentity `json:"identity"`
	}
	deleteIdentityReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to delete."`
	}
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

	route.Register(r, route.Route[createIdentityReq, createIdentityRes]{
		Method: http.MethodPost, Path: "/",
		OperationID: "createMachineIdentity", Tags: tags, Description: "Create machine identity",
		RateLimit: route.IdentityCreationLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *createIdentityReq) error {
			body := &req.Body
			name := strings.TrimSpace(*body.Name)
			body.Name, body.OrganizationID = &name, strings.TrimSpace(body.OrganizationID)
			if utf8.RuneCountInString(name) > 255 {
				return errutil.Invalid("String must contain at most 255 character(s)", "name")
			}
			if validate.ContainsLogUnsafeCharacters(name) {
				return errutil.Invalid(validate.LogUnsafeTextMessage, "name")
			}
			if body.Role != nil {
				role := strings.TrimSpace(*body.Role)
				if role == "" {
					return errutil.Invalid("String must contain at least 1 character(s)", "role")
				}
				body.Role = &role
			}
			return nil
		},
		Handler: func(ctx context.Context, req *createIdentityReq) (*createIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			metadata, err := parseMetadata(req.Body.Metadata)
			if err != nil {
				return nil, err
			}
			in := service.CreateIdentityInput{
				OrgID: req.Body.OrganizationID, Name: *req.Body.Name, Role: "no-access",
				HasDeleteProtection: req.Body.HasDeleteProtection, Metadata: metadata,
			}
			if req.Body.Role != nil {
				in.Role = *req.Body.Role
			}
			if req.Body.IsDisabled != nil {
				in.IsDisabled = *req.Body.IsDisabled
			}
			created, err := h.identities.Create(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			identity := created.Identity
			disabled := identity.IsDisabled()
			h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeCreateIdentity,
				Metadata: auditlog.CreateIdentityEventMetadata{
					IdentityID: identity.ID(), Name: identity.Name(), HasDeleteProtection: identity.HasDeleteProtection(), IsDisabled: &disabled,
				},
			}})
			h.telemetry.Record(ctx, "Machine Identity Created", actor.OrgID.String(), map[string]any{
				"orgId": req.Body.OrganizationID, "name": identity.Name(),
				"hasDeleteProtection": identity.HasDeleteProtection(), "identityId": identity.ID(),
			})
			return &createIdentityRes{Identity: createdIdentity{
				Identity: toIdentity(identity), AuthMethods: []string{}, Metadata: toIdentityMetadata(created.Metadata),
			}}, nil
		},
	})

	route.Register(r, route.Route[updateIdentityReq, updateIdentityRes]{
		Method: http.MethodPatch, Path: "/{identityId}",
		OperationID: "updateMachineIdentity", Tags: tags, Description: "Update machine identity",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *updateIdentityReq) error {
			body := &req.Body
			if body.Name != nil {
				name := strings.TrimSpace(*body.Name)
				if utf8.RuneCountInString(name) > 255 {
					return errutil.Invalid("String must contain at most 255 character(s)", "name")
				}
				body.Name = &name
			}
			if body.Role != nil {
				role := strings.TrimSpace(*body.Role)
				if role == "" {
					return errutil.Invalid("String must contain at least 1 character(s)", "role")
				}
				body.Role = &role
			}
			return nil
		},
		Handler: func(ctx context.Context, req *updateIdentityReq) (*updateIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.UpdateIdentityInput{Name: req.Body.Name, Role: req.Body.Role, HasDeleteProtection: req.Body.HasDeleteProtection}
			if req.Body.Metadata != nil {
				if in.Metadata, err = parseMetadata(req.Body.Metadata); err != nil {
					return nil, err
				}
			}
			updated, err := h.identities.Update(ctx, actor, req.IdentityID, in)
			if err != nil {
				return nil, err
			}
			identity := toIdentity(updated.Identity)
			identity.OrgID = actor.OrgID.String()
			h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentity,
				Metadata: auditlog.UpdateIdentityEventMetadata{
					IdentityID: identity.ID, Name: &identity.Name, HasDeleteProtection: &identity.HasDeleteProtection,
				},
			}})
			h.telemetry.Record(ctx, "Machine Identity Updated", identity.OrgID, map[string]any{
				"identityId": identity.ID, "orgId": identity.OrgID, "name": identity.Name, "hasDeleteProtection": identity.HasDeleteProtection,
			})
			return &updateIdentityRes{Identity: updatedIdentity{Identity: identity, Metadata: toIdentityMetadata(updated.Metadata)}}, nil
		},
	})

	route.Register(r, route.Route[deleteIdentityReq, identityRes]{
		Method: http.MethodDelete, Path: "/{identityId}",
		OperationID: "deleteMachineIdentity", Tags: tags, Description: "Delete machine identity",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *deleteIdentityReq) (*identityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.identities.Delete(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			identity := toIdentity(deleted)
			identity.OrgID = actor.OrgID.String()
			h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type:     auditlog.EventTypeDeleteIdentity,
				Metadata: auditlog.DeleteIdentityEventMetadata{IdentityID: identity.ID},
			}})
			h.telemetry.Record(ctx, "Machine Identity Deleted", identity.OrgID, map[string]any{"identityId": identity.ID, "orgId": identity.OrgID})
			return &identityRes{Identity: identity}, nil
		},
	})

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

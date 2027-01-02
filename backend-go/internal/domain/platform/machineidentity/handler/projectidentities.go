package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"

	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

// ProjectIdentityHandler serves /api/v1/projects/{projectId}/identities: the identities a project manages.
// Spec: backend/src/domains/platform/machine-identities/ce/router/project-identity-router.ts.
type ProjectIdentityHandler struct {
	identities *service.Identities
	audit      AuditRecorder
}

func NewProjectIdentityHandler(identities *service.Identities, audit AuditRecorder) *ProjectIdentityHandler {
	return &ProjectIdentityHandler{identities: identities, audit: audit}
}

// projectIdentity is the project router's sanitizedIdentitySchema: unlike the organization routes,
// its metadata entries carry their ID.
type projectIdentity struct {
	ownedIdentity
	ActiveLockoutAuthMethods *[]string           `json:"activeLockoutAuthMethods,omitempty"`
	Metadata                 *[]identityMetadata `json:"metadata,omitempty"`
}

type identityMetadata struct {
	Key   string `json:"key"`
	Value string `json:"value"`
	ID    string `json:"id"`
}

func (p projectIdentity) withMetadata(entries []service.IdentityMetadata) projectIdentity {
	metadata := make([]identityMetadata, 0, len(entries))
	for _, entry := range entries {
		metadata = append(metadata, identityMetadata{Key: entry.Key, Value: entry.Value, ID: entry.ID})
	}
	p.Metadata = &metadata
	return p
}

type (
	createProjectIdentityReq struct {
		ProjectID string `path:"projectId" doc:"The ID of the project to create the identity in"`
		Body      struct {
			Name                *string           `json:"name" validate:"required" doc:"The name of the machine identity to create."`
			HasDeleteProtection bool              `json:"hasDeleteProtection" doc:"Prevents deletion of the machine identity when enabled."`
			IsDisabled          *bool             `json:"isDisabled" doc:"Whether the machine identity is disabled."`
			Metadata            []metadataInput   `json:"metadata"`
			Roles               []json.RawMessage `json:"roles" validate:"max=50"`
		}
	}
	updateProjectIdentityReq struct {
		ProjectID  string `path:"projectId" doc:"The ID of the project"`
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update."`
		Body       struct {
			Name                *string         `json:"name" doc:"The new name of the machine identity."`
			HasDeleteProtection *bool           `json:"hasDeleteProtection" doc:"Prevents deletion of the machine identity when enabled."`
			Metadata            []metadataInput `json:"metadata"`
		}
	}
	projectIdentityStatusReq struct {
		ProjectID  string `path:"projectId" validate:"min=1,max=36" doc:"The ID of the project that manages the machine identity."`
		IdentityID string `path:"identityId" validate:"uuid" doc:"The ID of the machine identity to disable or enable."`
		Body       struct {
			IsDisabled *bool `json:"isDisabled" validate:"required" doc:"Whether the machine identity is disabled."`
		}
	}
	projectIdentityReq struct {
		ProjectID  string `path:"projectId" doc:"The ID of the project"`
		IdentityID string `path:"identityId" doc:"The ID of the machine identity."`
	}
	listProjectIdentitiesReq struct {
		ProjectID string `path:"projectId" doc:"The ID of the project"`
		Offset    int    `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from."`
		Limit     int    `query:"limit" default:"20" validate:"min=1,max=1000" doc:"The number of machine identities to return."`
		Search    string `query:"search" doc:"Filter machine identities by name."`
	}
	projectIdentityRes struct {
		Identity projectIdentity `json:"identity"`
	}
	listProjectIdentitiesRes struct {
		Identities []projectIdentity `json:"identities"`
		TotalCount int               `json:"totalCount"`
	}
)

// Register mounts the routes; the caller supplies the /api/v1/projects prefix.
func (h *ProjectIdentityHandler) Register(r *route.Router) {
	tags := []string{"Identities"}
	writers := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	readers := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

	route.Register(r, route.Route[createProjectIdentityReq, projectIdentityRes]{
		Method: http.MethodPost, Path: "/{projectId}/identities",
		OperationID: "createProjectMachineIdentity", Tags: tags, Description: "Create a project identity",
		RateLimit: route.WriteLimit, Auth: writers,
		Validate: func(_ context.Context, req *createProjectIdentityReq) error {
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
		Handler: func(ctx context.Context, req *createProjectIdentityReq) (*projectIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			metadata, err := parseMetadata(req.Body.Metadata)
			if err != nil {
				return nil, err
			}
			roles, auditRoles, err := parseProjectRoles(req.Body.Roles)
			if err != nil {
				return nil, err
			}
			projectID := strings.TrimSpace(req.ProjectID)
			created, err := h.identities.CreateManaged(ctx, actor, projectID, service.CreateProjectIdentityInput{
				Name: *req.Body.Name, HasDeleteProtection: req.Body.HasDeleteProtection, IsDisabled: req.Body.IsDisabled != nil && *req.Body.IsDisabled,
				Metadata: metadata, Roles: roles,
			})
			if err != nil {
				return nil, err
			}
			event := auditlog.CreateIdentityEventMetadata{
				IdentityID: created.Identity.ID(), Name: *req.Body.Name, HasDeleteProtection: req.Body.HasDeleteProtection,
				IsDisabled: req.Body.IsDisabled, Roles: auditRoles,
			}
			for _, entry := range metadata {
				event.Metadata = append(event.Metadata, auditlog.CreateIdentityEventMetadataMetadataItem{Key: entry.Key, Value: entry.Value})
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: projectID, Event: auditlog.Event{Type: auditlog.EventTypeCreateIdentity, Metadata: event},
			})
			identity := projectIdentity{ownedIdentity: toOwnedIdentity(created.Identity)}.withMetadata(created.Metadata)
			return &projectIdentityRes{Identity: identity}, nil
		},
	})

	route.Register(r, route.Route[updateProjectIdentityReq, projectIdentityRes]{
		Method: http.MethodPatch, Path: "/{projectId}/identities/{identityId}",
		OperationID: "updateProjectMachineIdentity", Tags: tags, Description: "Update a project identity",
		RateLimit: route.WriteLimit, Auth: writers,
		Validate: func(_ context.Context, req *updateProjectIdentityReq) error {
			if req.Body.Name == nil {
				return nil
			}
			name, err := validateIdentityName(*req.Body.Name)
			req.Body.Name = &name
			return err
		},
		Handler: func(ctx context.Context, req *updateProjectIdentityReq) (*projectIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, identityID := strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID)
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
			updated, err := h.identities.UpdateManaged(ctx, actor, projectID, identityID, in)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: projectID, Event: auditlog.Event{Type: auditlog.EventTypeUpdateIdentity, Metadata: event},
			})
			identity := projectIdentity{ownedIdentity: toOwnedIdentity(updated.Identity)}.withMetadata(updated.Metadata)
			return &projectIdentityRes{Identity: identity}, nil
		},
	})

	route.Register(r, route.Route[projectIdentityStatusReq, projectIdentityRes]{
		Method: http.MethodPatch, Path: "/{projectId}/identities/{identityId}/status",
		OperationID: "updateProjectMachineIdentityStatus", Tags: tags, Description: "Disable or enable a project identity",
		RateLimit: route.WriteLimit, Auth: writers,
		Handler: func(ctx context.Context, req *projectIdentityStatusReq) (*projectIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, identityID := strings.TrimSpace(req.ProjectID), strings.ToLower(strings.TrimSpace(req.IdentityID))
			identity, err := h.identities.SetManagedDisabled(ctx, actor, projectID, identityID, *req.Body.IsDisabled)
			if err != nil {
				return nil, err
			}
			name, disabled := identity.Name(), identity.IsDisabled()
			h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{
				Type:     auditlog.EventTypeUpdateIdentity,
				Metadata: auditlog.UpdateIdentityEventMetadata{IdentityID: identity.ID(), Name: &name, IsDisabled: &disabled},
			}})
			return &projectIdentityRes{Identity: projectIdentity{ownedIdentity: toOwnedIdentity(identity)}}, nil
		},
	})

	route.Register(r, route.Route[projectIdentityReq, projectIdentityRes]{
		Method: http.MethodDelete, Path: "/{projectId}/identities/{identityId}",
		OperationID: "deleteProjectMachineIdentity", Tags: tags, Description: "Delete a project identity",
		RateLimit: route.WriteLimit, Auth: writers,
		Handler: func(ctx context.Context, req *projectIdentityReq) (*projectIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, identityID := strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID)
			deleted, err := h.identities.DeleteManaged(ctx, actor, projectID, identityID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: projectID, Event: auditlog.Event{Type: auditlog.EventTypeDeleteIdentity, Metadata: auditlog.DeleteIdentityEventMetadata{IdentityID: identityID}},
			})
			return &projectIdentityRes{Identity: projectIdentity{ownedIdentity: toOwnedIdentity(deleted)}}, nil
		},
	})

	route.Register(r, route.Route[projectIdentityReq, projectIdentityRes]{
		Method: http.MethodGet, Path: "/{projectId}/identities/{identityId}",
		OperationID: "getProjectMachineIdentityById", Tags: tags, Description: "Get a project identity by ID",
		RateLimit: route.ReadLimit, Auth: readers,
		Handler: func(ctx context.Context, req *projectIdentityReq) (*projectIdentityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.identities.GetManaged(ctx, actor, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID))
			if err != nil {
				return nil, err
			}
			locked := found.LockedAuthMethods
			if locked == nil {
				locked = []string{}
			}
			identity := projectIdentity{
				ownedIdentity: toOwnedIdentity(found.Identity).withAuthMethods(found.AuthMethods), ActiveLockoutAuthMethods: &locked,
			}.withMetadata(found.Metadata)
			return &projectIdentityRes{Identity: identity}, nil
		},
	})

	route.Register(r, route.Route[listProjectIdentitiesReq, listProjectIdentitiesRes]{
		Method: http.MethodGet, Path: "/{projectId}/identities",
		OperationID: "listProjectMachineIdentities", Tags: tags, Description: "List identities in a project",
		RateLimit: route.ReadLimit, Auth: readers,
		Handler: func(ctx context.Context, req *listProjectIdentitiesReq) (*listProjectIdentitiesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, total, err := h.identities.ListManaged(ctx, actor, strings.TrimSpace(req.ProjectID), service.ListOwnedInput{
				Search: strings.TrimSpace(req.Search), Limit: req.Limit, Offset: req.Offset,
			})
			if err != nil {
				return nil, err
			}
			res := &listProjectIdentitiesRes{Identities: make([]projectIdentity, 0, len(found)), TotalCount: total}
			for _, details := range found {
				res.Identities = append(res.Identities, projectIdentity{ownedIdentity: toOwnedIdentity(details.Identity)}.withMetadata(details.Metadata))
			}
			return res, nil
		},
	})
}

type projectRoleInput struct {
	Role                     *string `json:"role"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode"`
	TemporaryRange           *string `json:"temporaryRange"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime"`
}

type projectRoleAudit struct {
	Role                     string  `json:"role"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
}

// parseProjectRoles applies the roles union of the create route: a permanent role, or a temporary one
// with a mode, a positive range and an ISO start time.
func parseProjectRoles(raw []json.RawMessage) ([]service.ProjectRoleRequest, []any, error) {
	roles := make([]service.ProjectRoleRequest, 0, len(raw))
	audit := make([]any, 0, len(raw))
	for i, entry := range raw {
		var in projectRoleInput
		if err := json.Unmarshal(entry, &in); err != nil || in.Role == nil || *in.Role == "" || len(*in.Role) > 255 {
			return nil, nil, errutil.Invalid("Invalid input", fmt.Sprintf("roles.%d", i))
		}
		role := service.ProjectRoleRequest{Role: *in.Role, IsTemporary: in.IsTemporary}
		if !in.IsTemporary {
			roles = append(roles, role)
			audit = append(audit, projectRoleAudit{Role: role.Role})
			continue
		}
		if in.TemporaryMode == nil || *in.TemporaryMode != "relative" {
			return nil, nil, errutil.Invalid("Invalid enum value. Expected 'relative'", fmt.Sprintf("roles.%d.temporaryMode", i))
		}
		if in.TemporaryRange == nil || len(*in.TemporaryRange) > 64 {
			return nil, nil, errutil.Invalid("Invalid input", fmt.Sprintf("roles.%d.temporaryRange", i))
		}
		if d, ok := acmodels.ParseRange(*in.TemporaryRange); !ok || d <= 0 {
			return nil, nil, errutil.Invalid("Temporary range must be a positive number", fmt.Sprintf("roles.%d.temporaryRange", i))
		}
		if in.TemporaryAccessStartTime == nil {
			return nil, nil, errutil.Invalid("Required", fmt.Sprintf("roles.%d.temporaryAccessStartTime", i))
		}
		startsAt, err := time.Parse(time.RFC3339Nano, *in.TemporaryAccessStartTime)
		if err != nil || !strings.HasSuffix(*in.TemporaryAccessStartTime, "Z") {
			return nil, nil, errutil.Invalid("Invalid datetime", fmt.Sprintf("roles.%d.temporaryAccessStartTime", i))
		}
		role.TemporaryMode, role.TemporaryRange, role.TemporaryAccessStartTime = *in.TemporaryMode, *in.TemporaryRange, &startsAt
		roles = append(roles, role)
		audit = append(audit, projectRoleAudit{
			Role: role.Role, IsTemporary: true, TemporaryMode: in.TemporaryMode,
			TemporaryRange: in.TemporaryRange, TemporaryAccessStartTime: in.TemporaryAccessStartTime,
		})
	}
	if len(raw) == 0 {
		return nil, nil, nil
	}
	return roles, audit, nil
}

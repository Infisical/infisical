package handler

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	Record(context.Context, *auth.Identity, *auditlog.RecordInput)
}

type createProjectBody struct {
	Name                *string      `json:"projectName" validate:"required"`
	Description         *string      `json:"projectDescription,omitempty"`
	Slug                *string      `json:"slug,omitempty"`
	KMSKeyID            *string      `json:"kmsKeyId,omitempty"`
	Template            *string      `json:"template,omitempty" default:"default"`
	Type                *models.Type `json:"type,omitempty" default:"secret-manager" enum:"secret-manager,cert-manager,kms,secret-scanning,pam,agent-vault,infra-management"`
	DefaultEnvironments *bool        `json:"shouldCreateDefaultEnvs,omitempty" default:"true"`
	HasDeleteProtection *bool        `json:"hasDeleteProtection,omitempty" default:"false"`
}

type createProjectReq struct{ Body createProjectBody }
type createProjectRes struct {
	Project projectWithEnv `json:"project"`
}

type deleteProjectReq struct {
	ID   string `path:"projectId"`
	Hard string `query:"hardDelete" default:"false" enum:"true,false" validate:"oneof=true false"`
}
type deletedProjectReq struct {
	ID string `path:"projectId" validate:"max=36"`
}
type writeProjectRes struct {
	Project project `json:"project"`
}
type deleteProjectRes struct {
	Project *project `json:"project,omitempty"`
}

type updateProjectBody struct {
	Name                                        *string  `json:"name,omitempty"`
	Description                                 *string  `json:"description,omitempty"`
	AutoCapitalization                          *bool    `json:"autoCapitalization,omitempty"`
	HasDeleteProtection                         *bool    `json:"hasDeleteProtection,omitempty"`
	EnforceEncryptedSecretManagerSecretMetadata *bool    `json:"enforceEncryptedSecretManagerSecretMetadata,omitempty"`
	Slug                                        *string  `json:"slug,omitempty"`
	SecretSharing                               *bool    `json:"secretSharing,omitempty"`
	ShowSnapshotsLegacy                         *bool    `json:"showSnapshotsLegacy,omitempty"`
	SecretDetectionIgnoreValues                 []string `json:"secretDetectionIgnoreValues,omitzero"`
	PitVersionLimit                             *float64 `json:"pitVersionLimit,omitempty" validate:"omitempty,min=1,max=100"`
	AuditLogsRetentionDays                      *int     `json:"auditLogsRetentionDays,omitempty" validate:"omitempty,min=1,max=365"`
	DefaultMembershipRoleSlug                   *string  `json:"defaultMembershipRoleSlug,omitempty"`
}

type updateProjectReq struct {
	ID   string `path:"projectId"`
	Body updateProjectBody
}

func (h *Handler) registerWrites(r *route.Router) {
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	route.Register(r, route.Route[createProjectReq, createProjectRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createProject", Tags: []string{"Projects"},
		RateLimit: route.ProjectCreationLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: validateCreateProject, Handler: h.createProject,
	})
	route.Register(r, route.Route[updateProjectReq, writeProjectRes]{
		Method: http.MethodPatch, Path: "/{projectId}", OperationID: "updateProject", Tags: []string{"Projects"},
		RateLimit: route.WriteLimit, Auth: write, Validate: validateUpdateProject, Handler: h.updateProject,
	})
	route.Register(r, route.Route[deleteProjectReq, deleteProjectRes]{
		Method: http.MethodDelete, Path: "/{projectId}", OperationID: "deleteProject", Tags: []string{"Projects"},
		RateLimit: route.WriteLimit, Auth: write, Handler: h.deleteProject,
	})
	route.Register(r, route.Route[deletedProjectReq, writeProjectRes]{
		Method: http.MethodDelete, Path: "/deleted/{projectId}", OperationID: "permanentlyDeleteProject", Tags: []string{"Projects"},
		RateLimit: route.WriteLimit, Auth: write, Handler: h.permanentlyDeleteProject,
	})
	route.Register(r, route.Route[deletedProjectReq, writeProjectRes]{
		Method: http.MethodPost, Path: "/{projectId}/restore", OperationID: "restoreProject", Tags: []string{"Projects"},
		RateLimit: route.WriteLimit, Auth: write, Handler: h.restoreProject,
	})
	h.registerAuditRetention(r)
}

var projectSlug = regexp.MustCompile(`^[a-z0-9]+(?:[_-][a-z0-9]+)*$`)
var createSlug = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

func validateSlug(field *string, minLen int, key, label string) error {
	const maxLen = 64
	if field == nil {
		return nil
	}
	*field = strings.TrimSpace(*field)
	length := len(utf16.Encode([]rune(*field)))
	if length < minLen {
		unit := "characters"
		if minLen == 1 {
			unit = "character"
		}
		return errutil.Invalid(fmt.Sprintf("%s field must be at least %d lowercase %s", label, minLen, unit), key)
	}
	if length > maxLen {
		return errutil.Invalid(fmt.Sprintf("%s field must be at most %d lowercase characters", label, maxLen), key)
	}
	if !createSlug.MatchString(*field) {
		return errutil.Invalid(label+" field can only contain lowercase letters, numbers, and hyphens", key)
	}
	return nil
}

func trimField(field *string, maxLen int, name, tooLong string) error {
	if field == nil {
		return nil
	}
	*field = strings.TrimSpace(*field)
	if len(utf16.Encode([]rune(*field))) > maxLen {
		return errutil.Invalid(tooLong, name)
	}
	return nil
}

func validateCreateProject(_ context.Context, req *createProjectReq) error {
	b := &req.Body
	if err := trimField(b.Name, 64, "projectName", "Name must be 64 or fewer characters"); err != nil {
		return err
	}
	if err := trimField(b.Description, 1024, "projectDescription", "Description must be 1024 or fewer characters"); err != nil {
		return err
	}
	if err := validateSlug(b.Slug, 5, "slug", "Slug"); err != nil {
		return err
	}
	if err := validateSlug(b.Template, 1, "template", "Template Name"); err != nil {
		return err
	}
	if b.Type != nil {
		switch *b.Type {
		case models.TypeSecretManager, models.TypeCertificateManager, models.TypeKMS, models.TypeSecretScanning, models.TypePAM, models.TypeAgentVault, models.TypeIacManagement:
		default:
			return errutil.Invalid("Invalid project type", "type")
		}
	}
	return nil
}

func validateUpdateProject(_ context.Context, req *updateProjectReq) error {
	b := &req.Body
	if err := trimField(b.Name, 64, "name", "Name must be 64 or fewer characters"); err != nil {
		return err
	}
	if err := trimField(b.Description, 1024, "description", "Description must be 1024 or fewer characters"); err != nil {
		return err
	}
	if err := trimField(b.Slug, 64, "slug", "Slug must be 64 characters or fewer"); err != nil {
		return err
	}
	if b.Slug != nil && !projectSlug.MatchString(*b.Slug) {
		return errutil.Invalid("Project slug can only contain lowercase letters and numbers, with optional single hyphens (-) or underscores (_) between words. Cannot start or end with a hyphen or underscore.", "slug")
	}
	return validateSlug(b.DefaultMembershipRoleSlug, 1, "defaultMembershipRoleSlug", "Default role slug")
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, id string, kind auditlog.EventType, metadata any) {
	h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: id, Event: auditlog.Event{Type: kind, Metadata: metadata}})
}

func (h *Handler) createProject(ctx context.Context, req *createProjectReq) (*createProjectRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := &req.Body
	in := service.CreateInput{
		Project:  models.NewInput{Name: *b.Name, Description: b.Description, Type: models.TypeSecretManager, HasDeleteProtection: new(bool)},
		Template: "default", DefaultEnvironments: true,
	}
	if b.Type != nil {
		in.Project.Type = *b.Type
	}
	if b.Slug != nil {
		in.Project.Slug = *b.Slug
	}
	if b.Template != nil {
		in.Template = *b.Template
	}
	if b.KMSKeyID != nil {
		in.KMSKeyID = *b.KMSKeyID
	}
	if b.HasDeleteProtection != nil {
		in.Project.HasDeleteProtection = b.HasDeleteProtection
	}
	if b.DefaultEnvironments != nil {
		in.DefaultEnvironments = *b.DefaultEnvironments
	}
	d, err := h.svc.Create(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	b.Type, b.Template, b.DefaultEnvironments, b.HasDeleteProtection = &in.Project.Type, &in.Template, &in.DefaultEnvironments, in.Project.HasDeleteProtection
	h.record(ctx, actor, d.Project.ID(), auditlog.EventTypeCreateProject, struct {
		createProjectBody
		Name string `json:"name"`
	}{createProjectBody: *b, Name: *b.Name})
	return &createProjectRes{Project: toProjectWithEnv(d)}, nil
}

func (h *Handler) updateProject(ctx context.Context, req *updateProjectReq) (*writeProjectRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := &req.Body
	u := models.Update{Name: b.Name, Description: b.Description, Slug: b.Slug, AutoCapitalization: b.AutoCapitalization,
		HasDeleteProtection: b.HasDeleteProtection, SecretSharing: b.SecretSharing, ShowSnapshotsLegacy: b.ShowSnapshotsLegacy,
		EnforceEncryptedSecretManagerSecretMetadata: b.EnforceEncryptedSecretManagerSecretMetadata,
		SecretDetectionIgnoreValues:                 b.SecretDetectionIgnoreValues, AuditLogsRetentionDays: b.AuditLogsRetentionDays}
	if b.PitVersionLimit != nil {
		pit := int(*b.PitVersionLimit + .5)
		u.PitVersionLimit = &pit
	}
	p, err := h.svc.Update(ctx, actor, strings.TrimSpace(req.ID), &u, b.DefaultMembershipRoleSlug)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, p.ID(), auditlog.EventTypeUpdateProject, b)
	if b.AuditLogsRetentionDays != nil {
		h.record(ctx, actor, p.ID(), auditlog.EventTypeUpdateAuditLogSettings, map[string]any{"scope": "project", "auditLogsRetentionDays": *b.AuditLogsRetentionDays})
	}
	return &writeProjectRes{Project: toProject(p)}, nil
}

func (h *Handler) recordDelete(ctx context.Context, actor *auth.Identity, d service.DeletionResult) project {
	h.record(ctx, actor, d.Project.ID(), auditlog.EventTypeDeleteProject, map[string]any{
		"id": d.Project.ID(), "name": d.Project.Name(), "softDelete": true, "hardDelete": d.Hard, "deleteAfter": d.Project.DeleteAfter(),
	})
	p := toProject(d.Project)
	p.Slug = d.Slug
	return p
}

func (h *Handler) deleteProject(ctx context.Context, req *deleteProjectReq) (*deleteProjectRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.Delete(ctx, actor, strings.TrimSpace(req.ID), req.Hard == "true")
	if err != nil {
		return nil, err
	}
	p := h.recordDelete(ctx, actor, d)
	return &deleteProjectRes{Project: &p}, nil
}

func (h *Handler) permanentlyDeleteProject(ctx context.Context, req *deletedProjectReq) (*writeProjectRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.PermanentlyDelete(ctx, actor, strings.TrimSpace(req.ID))
	if err != nil {
		return nil, err
	}
	return &writeProjectRes{Project: h.recordDelete(ctx, actor, d)}, nil
}

func (h *Handler) restoreProject(ctx context.Context, req *deletedProjectReq) (*writeProjectRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	p, err := h.svc.Restore(ctx, actor, strings.TrimSpace(req.ID))
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, p.ID(), auditlog.EventTypeRestoreProject, map[string]string{"id": p.ID(), "name": p.Name(), "slug": p.Slug()})
	return &writeProjectRes{Project: toProject(p)}, nil
}

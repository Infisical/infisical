package handler

import (
	"context"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const commentMaxLength = 10000

// WrittenSecret is the secretRawSchema of a write response, which has no tags or path.
type WrittenSecret struct {
	ID                       string  `json:"id"`
	UnderscoreID             string  `json:"_id"`
	Workspace                string  `json:"workspace"`
	Environment              string  `json:"environment"`
	Version                  int     `json:"version"`
	Type                     string  `json:"type"`
	SecretKey                string  `json:"secretKey"`
	SecretValue              string  `json:"secretValue"`
	SecretComment            string  `json:"secretComment"`
	SecretReminderNote       *string `json:"secretReminderNote"`
	SecretReminderRepeatDays *int    `json:"secretReminderRepeatDays"`
	SkipMultilineEncoding    *bool   `json:"skipMultilineEncoding"`
	CreatedAt                string  `json:"createdAt"`
	UpdatedAt                string  `json:"updatedAt"`
	*RotationFields
}

// RotationFields are present on create and update responses only.
type RotationFields struct {
	IsRotatedSecret bool    `json:"isRotatedSecret"`
	RotationID      *string `json:"rotationId"`
}

func withRotation(ws WrittenSecret) WrittenSecret {
	ws.RotationFields = &RotationFields{}
	return ws
}

type writtenRes struct {
	Secret WrittenSecret `json:"secret"`
}

type createFields struct {
	SecretPath               *string          `json:"secretPath"`
	SecretValue              *string          `json:"secretValue"`
	SecretComment            string           `json:"secretComment"`
	SecretMetadata           []map[string]any `json:"secretMetadata"`
	TagIDs                   []uuid.UUID      `json:"tagIds"`
	SkipMultilineEncoding    *bool            `json:"skipMultilineEncoding"`
	Type                     string           `json:"type" enum:"shared,personal" validate:"omitempty,oneof=shared personal"`
	SecretReminderRepeatDays *int             `json:"secretReminderRepeatDays"`
	SecretReminderNote       *string          `json:"secretReminderNote"`
}

type createV4Req struct {
	SecretName string `path:"secretName"`
	Body       struct {
		ProjectID   string `json:"projectId" validate:"required"`
		Environment string `json:"environment" validate:"required"`
		createFields
	}
}

type createV3Req struct {
	SecretName string `path:"secretName"`
	Body       struct {
		WorkspaceID *string `json:"workspaceId"`
		ProjectSlug *string `json:"projectSlug"`
		Environment string  `json:"environment" validate:"required"`
		createFields
	}
}

func (h *Handler) registerCreateV4(r *route.Router) {
	route.Register(r, route.Route[createV4Req, writtenRes]{
		Method: http.MethodPost, Path: "/{secretName}", OperationID: "createSecretV4", Tags: []string{"Secrets"},
		Summary: "Create secret", RateLimit: route.SecretsLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *createV4Req) (*writtenRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return h.create(ctx, actor, req.Body.ProjectID, req.Body.Environment, req.SecretName, &req.Body.createFields)
		},
	})
}

func (h *Handler) registerCreateV3(r *route.Router) {
	route.Register(r, route.Route[createV3Req, writtenRes]{
		Method: http.MethodPost, Path: "/raw/{secretName}", Tags: []string{"Secrets"}, Deprecated: true,
		Summary: "Create secret", RateLimit: route.SecretsLimit, Auth: legacyModes,
		Handler: func(ctx context.Context, req *createV3Req) (*writtenRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.projects.ResolveProjectID(ctx, actor.OrgID, req.Body.WorkspaceID, req.Body.ProjectSlug)
			if err != nil {
				return nil, err
			}
			return h.create(ctx, actor, projectID, req.Body.Environment, req.SecretName, &req.Body.createFields)
		},
	})
}

// trimSecretValue keeps one trailing newline, matching the TS body transform.
func trimSecretValue(value string) string {
	if strings.HasSuffix(value, "\n") {
		return strings.TrimSpace(value) + "\n"
	}
	return strings.TrimSpace(value)
}

func (f *createFields) validate() error {
	f.SecretComment = strings.TrimSpace(f.SecretComment)
	if utf8.RuneCountInString(f.SecretComment) > commentMaxLength {
		return errutil.Invalid("Secret comment must be 10000 or fewer characters", "secretComment")
	}
	if f.SecretReminderNote != nil && utf8.RuneCountInString(*f.SecretReminderNote) > models.ReminderNoteMaxLength {
		return errutil.Invalid("Secret reminder note cannot exceed 1024 characters", "secretReminderNote")
	}
	return nil
}

func (h *Handler) create(ctx context.Context, actor *auth.Identity, projectID, environment, secretName string, f *createFields) (*writtenRes, error) {
	if f.SecretValue == nil {
		return nil, errutil.Issues(errutil.Required("string", "secretValue"))
	}
	if err := f.validate(); err != nil {
		return nil, err
	}
	typ := models.TypeShared
	if f.Type != "" {
		typ = models.Type(f.Type)
	}
	secretPath := "/"
	if f.SecretPath != nil {
		secretPath = cleanPath(*f.SecretPath)
	}
	environment = strings.TrimSpace(environment)
	created, err := h.secrets.Create(ctx, actor, &service.CreateInput{
		ProjectID: strings.TrimSpace(projectID), Environment: environment, SecretPath: secretPath,
		SecretName: secretName, Type: typ, SecretValue: trimSecretValue(*f.SecretValue), SecretComment: f.SecretComment,
		SkipMultilineEncoding: f.SkipMultilineEncoding, TagIDs: f.TagIDs, ReminderNote: f.SecretReminderNote,
		ReminderRepeatDays: f.SecretReminderRepeatDays, HasMetadata: len(f.SecretMetadata) > 0,
	})
	if err != nil {
		return nil, err
	}
	rec := created.Secret
	tagNames := make([]string, 0, len(created.Tags))
	for _, tag := range created.Tags {
		tagNames = append(tagNames, tag.Slug)
	}
	h.recorder.Audit(ctx, actor, projectID, audit.EventTypeCreateSecret, map[string]any{
		"environment": environment, "secretPath": secretPath, "secretId": rec.ID.String(), "secretKey": secretName,
		"secretVersion": rec.Version, "secretTags": tagNames,
	})
	return &writtenRes{Secret: withRotation(toWrittenSecret(projectID, environment, rec, created.Value, created.Comment))}, nil
}

func toWrittenSecret(projectID, environment string, rec models.Record, value, comment string) WrittenSecret {
	return WrittenSecret{
		ID: rec.ID.String(), UnderscoreID: rec.ID.String(), Workspace: projectID, Environment: environment,
		Version: rec.Version, Type: string(rec.Type), SecretKey: rec.Key, SecretValue: value, SecretComment: comment,
		SecretReminderNote: rec.ReminderNote, SecretReminderRepeatDays: rec.ReminderRepeatDays,
		SkipMultilineEncoding: rec.SkipMultilineEncoding,
		CreatedAt:             rec.CreatedAt.UTC().Format(timestampLayout), UpdatedAt: rec.UpdatedAt.UTC().Format(timestampLayout),
	}
}

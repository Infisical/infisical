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

type updateFields struct {
	SecretPath               *string           `json:"secretPath"`
	SecretValue              *string           `json:"secretValue"`
	SecretComment            *string           `json:"secretComment"`
	SkipMultilineEncoding    *bool             `json:"skipMultilineEncoding"`
	Type                     string            `json:"type" enum:"shared,personal" validate:"omitempty,oneof=shared personal"`
	TagIDs                   []uuid.UUID       `json:"tagIds"`
	Metadata                 map[string]string `json:"metadata"`
	SecretMetadata           []map[string]any  `json:"secretMetadata"`
	SecretReminderNote       *string           `json:"secretReminderNote"`
	SecretReminderRepeatDays *int              `json:"secretReminderRepeatDays"`
	SecretReminderRecipients []uuid.UUID       `json:"secretReminderRecipients"`
	NewSecretName            *string           `json:"newSecretName"`
}

type updateV4Req struct {
	SecretName string `path:"secretName"`
	Body       struct {
		ProjectID   string `json:"projectId" validate:"required"`
		Environment string `json:"environment" validate:"required"`
		updateFields
	}
}

type updateV3Req struct {
	SecretName string `path:"secretName"`
	Body       struct {
		WorkspaceID *string `json:"workspaceId"`
		ProjectSlug *string `json:"projectSlug"`
		Environment string  `json:"environment" validate:"required"`
		updateFields
	}
}

func (h *Handler) registerUpdateV4(r *route.Router) {
	route.Register(r, route.Route[updateV4Req, modifiedRes]{
		Method: http.MethodPatch, Path: "/{secretName}", OperationID: "updateSecretV4", Tags: []string{"Secrets"},
		Summary: "Update secret", RateLimit: route.SecretsLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *updateV4Req) (*modifiedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return h.update(ctx, actor, req.Body.ProjectID, req.Body.Environment, req.SecretName, &req.Body.updateFields)
		},
	})
}

func (h *Handler) registerUpdateV3(r *route.Router) {
	route.Register(r, route.Route[updateV3Req, modifiedRes]{
		Method: http.MethodPatch, Path: "/raw/{secretName}", Tags: []string{"Secrets"}, Deprecated: true,
		Summary: "Update secret", RateLimit: route.SecretsLimit, Auth: legacyModes,
		Handler: func(ctx context.Context, req *updateV3Req) (*modifiedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.projects.ResolveProjectID(ctx, actor.OrgID, req.Body.WorkspaceID, req.Body.ProjectSlug)
			if err != nil {
				return nil, err
			}
			return h.update(ctx, actor, projectID, req.Body.Environment, req.SecretName, &req.Body.updateFields)
		},
	})
}

func (f *updateFields) validate() error {
	if f.SecretComment != nil && utf8.RuneCountInString(*f.SecretComment) > commentMaxLength {
		return errutil.Invalid("Secret comment must be 10000 or fewer characters", "secretComment")
	}
	if f.SecretReminderNote != nil && utf8.RuneCountInString(*f.SecretReminderNote) > models.ReminderNoteMaxLength {
		return errutil.Invalid("Secret reminder note cannot exceed 1024 characters", "secretReminderNote")
	}
	if f.NewSecretName != nil && *f.NewSecretName != "" {
		if _, err := models.ValidateName(*f.NewSecretName); err != nil {
			return errutil.Invalid(err.Error(), "newSecretName")
		}
	}
	return nil
}

func (h *Handler) update(ctx context.Context, actor *auth.Identity, projectID, environment, secretName string, f *updateFields) (*modifiedRes, error) {
	if err := f.validate(); err != nil {
		return nil, err
	}
	in := &service.UpdateInput{
		ProjectID: strings.TrimSpace(projectID), Environment: strings.TrimSpace(environment), SecretPath: "/",
		SecretName: secretName, Type: models.TypeShared, SecretComment: f.SecretComment,
		SkipMultilineEncoding: f.SkipMultilineEncoding, TagIDs: f.TagIDs, ReminderNote: f.SecretReminderNote,
		ReminderRepeatDays: f.SecretReminderRepeatDays, HasMetadata: len(f.SecretMetadata) > 0,
	}
	if f.Type != "" {
		in.Type = models.Type(f.Type)
	}
	if f.SecretPath != nil {
		in.SecretPath = cleanPath(*f.SecretPath)
	}
	if f.SecretValue != nil {
		value := trimSecretValue(*f.SecretValue)
		in.SecretValue = &value
	}
	if f.NewSecretName != nil {
		name := strings.TrimSpace(*f.NewSecretName)
		in.NewSecretName = &name
	}
	for _, id := range f.SecretReminderRecipients {
		in.ReminderRecipients = append(in.ReminderRecipients, id.String())
	}
	updated, err := h.secrets.Update(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	rec := updated.Secret
	tagNames := make([]string, 0, len(updated.Tags))
	for _, tag := range updated.Tags {
		tagNames = append(tagNames, tag.Slug)
	}
	h.recorder.Audit(ctx, actor, in.ProjectID, audit.EventTypeUpdateSecret, map[string]any{
		"environment": in.Environment, "secretPath": in.SecretPath, "secretId": rec.ID.String(), "secretKey": secretName,
		"secretVersion": rec.Version, "secretTags": tagNames,
	})
	return &modifiedRes{Secret: ModifiedSecret{
		WrittenSecret:     withRotation(toWrittenSecret(in.ProjectID, in.Environment, rec, updated.Value, updated.Comment)),
		SecretValueHidden: updated.ValueHidden,
	}}, nil
}

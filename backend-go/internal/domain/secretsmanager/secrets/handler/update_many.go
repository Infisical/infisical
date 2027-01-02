package handler

import (
	"context"
	"fmt"
	"net/http"
	"sort"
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

type updateManyItem struct {
	SecretKey                string           `json:"secretKey" validate:"required"`
	SecretValue              *string          `json:"secretValue"`
	SecretPath               *string          `json:"secretPath"`
	SecretComment            *string          `json:"secretComment"`
	SkipMultilineEncoding    *bool            `json:"skipMultilineEncoding"`
	NewSecretName            *string          `json:"newSecretName"`
	TagIDs                   []uuid.UUID      `json:"tagIds"`
	SecretReminderNote       *string          `json:"secretReminderNote"`
	SecretMetadata           []map[string]any `json:"secretMetadata"`
	SecretReminderRepeatDays *float64         `json:"secretReminderRepeatDays"`
}

type updateManyBody struct {
	Environment string           `json:"environment" validate:"required"`
	SecretPath  *string          `json:"secretPath"`
	Mode        string           `json:"mode" enum:"ignore,upsert,failOnNotFound" validate:"omitempty,oneof=ignore upsert failOnNotFound"`
	Secrets     []updateManyItem `json:"secrets" validate:"required"`
}

type updateManyV4Req struct {
	Body struct {
		ProjectID string `json:"projectId" validate:"required"`
		updateManyBody
	}
}

type updateManyV3Req struct {
	Body struct {
		WorkspaceID *string `json:"workspaceId"`
		ProjectSlug *string `json:"projectSlug"`
		updateManyBody
	}
}

type modifiedManyRes struct {
	Secrets []ModifiedSecret `json:"secrets"`
}

func (h *Handler) registerUpdateManyV4(r *route.Router) {
	route.Register(r, route.Route[updateManyV4Req, modifiedManyRes]{
		Method: http.MethodPatch, Path: "/batch", OperationID: "updateManySecretsV4", Tags: []string{"Secrets"},
		Summary: "Update many secrets", RateLimit: route.SecretsLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *updateManyV4Req) (*modifiedManyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return h.updateMany(ctx, actor, req.Body.ProjectID, &req.Body.updateManyBody)
		},
	})
}

func (h *Handler) registerUpdateManyV3(r *route.Router) {
	route.Register(r, route.Route[updateManyV3Req, modifiedManyRes]{
		Method: http.MethodPatch, Path: "/batch/raw", Tags: []string{"Secrets"}, Deprecated: true,
		Summary: "Update many secrets", RateLimit: route.SecretsLimit, Auth: legacyModes,
		Handler: func(ctx context.Context, req *updateManyV3Req) (*modifiedManyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.projects.ResolveProjectID(ctx, actor.OrgID, req.Body.WorkspaceID, req.Body.ProjectSlug)
			if err != nil {
				return nil, err
			}
			return h.updateMany(ctx, actor, projectID, &req.Body.updateManyBody)
		},
	})
}

func (h *Handler) updateMany(ctx context.Context, actor *auth.Identity, projectID string, body *updateManyBody) (*modifiedManyRes, error) {
	if err := h.validateBatchSize(len(body.Secrets)); err != nil {
		return nil, err
	}
	in := &service.UpdateManyInput{
		ProjectID: strings.TrimSpace(projectID), Environment: strings.TrimSpace(body.Environment), SecretPath: "/",
		Mode: service.UpdateModeFailOnNotFound,
	}
	if body.SecretPath != nil {
		in.SecretPath = cleanPath(*body.SecretPath)
	}
	if body.Mode != "" {
		in.Mode = service.UpdateMode(body.Mode)
	}
	for i, item := range body.Secrets {
		converted, err := toUpdateManyItem(i, item)
		if err != nil {
			return nil, err
		}
		in.Secrets = append(in.Secrets, converted)
	}
	// TS sorts by key before writing so concurrent batches take row locks in the same order.
	sort.SliceStable(in.Secrets, func(a, b int) bool { return in.Secrets[a].SecretName < in.Secrets[b].SecretName })

	updated, err := h.secrets.UpdateMany(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	out := &modifiedManyRes{Secrets: make([]ModifiedSecret, 0, len(updated))}
	var updatedAudit, createdAudit []map[string]any
	for _, u := range updated {
		entry := map[string]any{
			"secretId": u.Secret.ID.String(), "secretPath": u.SecretPath, "secretKey": u.Secret.Key, "secretVersion": u.Secret.Version,
		}
		if u.Secret.Version == 1 {
			createdAudit = append(createdAudit, entry)
		} else {
			tagNames := make([]string, 0, len(u.Tags))
			for _, tag := range u.Tags {
				tagNames = append(tagNames, tag.Slug)
			}
			entry["secretTags"] = tagNames
			updatedAudit = append(updatedAudit, entry)
		}
		out.Secrets = append(out.Secrets, ModifiedSecret{
			WrittenSecret:     withRotation(toWrittenSecret(in.ProjectID, in.Environment, u.Secret, u.Value, u.Comment)),
			SecretValueHidden: u.ValueHidden,
		})
	}
	if updatedAudit == nil {
		updatedAudit = []map[string]any{}
	}
	h.recorder.Audit(ctx, actor, in.ProjectID, audit.EventTypeUpdateSecrets, map[string]any{
		"environment": in.Environment, "secretPath": in.SecretPath, "secrets": updatedAudit,
	})
	if len(createdAudit) > 0 {
		h.recorder.Audit(ctx, actor, in.ProjectID, audit.EventTypeCreateSecrets, map[string]any{
			"environment": in.Environment, "secretPath": in.SecretPath, "secrets": createdAudit,
		})
	}
	return out, nil
}

func toUpdateManyItem(i int, item updateManyItem) (service.UpdateManyItem, error) {
	field := func(name string) string { return fmt.Sprintf("secrets.%d.%s", i, name) }
	name, err := models.ValidateName(item.SecretKey)
	if err != nil {
		return service.UpdateManyItem{}, errutil.Invalid(err.Error(), field("secretKey"))
	}
	out := service.UpdateManyItem{
		SecretName: name, SkipMultilineEncoding: item.SkipMultilineEncoding, TagIDs: item.TagIDs, HasMetadata: len(item.SecretMetadata) > 0,
	}
	if item.NewSecretName != nil {
		newName, err := models.ValidateName(*item.NewSecretName)
		if err != nil {
			return out, errutil.Invalid(err.Error(), field("newSecretName"))
		}
		out.NewSecretName = &newName
	}
	if item.SecretValue != nil {
		value := trimSecretValue(*item.SecretValue)
		out.SecretValue = &value
	}
	if item.SecretPath != nil {
		path := cleanPath(*item.SecretPath)
		out.SecretPath = &path
	}
	if item.SecretComment != nil {
		comment := strings.TrimSpace(*item.SecretComment)
		if utf8.RuneCountInString(comment) > commentMaxLength {
			return out, errutil.Invalid("Secret comment must be 10000 or fewer characters", field("secretComment"))
		}
		out.SecretComment = &comment
	}
	if item.SecretReminderNote != nil && utf8.RuneCountInString(*item.SecretReminderNote) > models.ReminderNoteMaxLength {
		return out, errutil.Invalid("Secret reminder note cannot exceed 1024 characters", field("secretReminderNote"))
	}
	return out, nil
}

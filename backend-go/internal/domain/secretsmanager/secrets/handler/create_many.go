package handler

import (
	"context"
	"fmt"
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

type createManyItem struct {
	SecretKey             string            `json:"secretKey" validate:"required"`
	SecretValue           string            `json:"secretValue"`
	SecretComment         *string           `json:"secretComment"`
	SkipMultilineEncoding *bool             `json:"skipMultilineEncoding"`
	Metadata              map[string]string `json:"metadata"`
	SecretMetadata        []map[string]any  `json:"secretMetadata"`
	TagIDs                []uuid.UUID       `json:"tagIds"`
}

type createManyV4Req struct {
	Body struct {
		ProjectID   string           `json:"projectId" validate:"required"`
		Environment string           `json:"environment" validate:"required"`
		SecretPath  *string          `json:"secretPath"`
		Secrets     []createManyItem `json:"secrets" validate:"required"`
	}
}

type createManyV3Req struct {
	Body struct {
		WorkspaceID *string          `json:"workspaceId"`
		ProjectSlug *string          `json:"projectSlug"`
		Environment string           `json:"environment" validate:"required"`
		SecretPath  *string          `json:"secretPath"`
		Secrets     []createManyItem `json:"secrets" validate:"required"`
	}
}

type writtenManyRes struct {
	Secrets []WrittenSecret `json:"secrets"`
}

func (h *Handler) registerCreateManyV4(r *route.Router) {
	route.Register(r, route.Route[createManyV4Req, writtenManyRes]{
		Method: http.MethodPost, Path: "/batch", OperationID: "createManySecretsV4", Tags: []string{"Secrets"},
		Summary: "Create many secrets", RateLimit: route.SecretsLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *createManyV4Req) (*writtenManyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return h.createMany(ctx, actor, req.Body.ProjectID, req.Body.Environment, req.Body.SecretPath, req.Body.Secrets)
		},
	})
}

func (h *Handler) registerCreateManyV3(r *route.Router) {
	route.Register(r, route.Route[createManyV3Req, writtenManyRes]{
		Method: http.MethodPost, Path: "/batch/raw", Tags: []string{"Secrets"}, Deprecated: true,
		Summary: "Create many secrets", RateLimit: route.SecretsLimit, Auth: legacyModes,
		Handler: func(ctx context.Context, req *createManyV3Req) (*writtenManyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.projects.ResolveProjectID(ctx, actor.OrgID, req.Body.WorkspaceID, req.Body.ProjectSlug)
			if err != nil {
				return nil, err
			}
			return h.createMany(ctx, actor, projectID, req.Body.Environment, req.Body.SecretPath, req.Body.Secrets)
		},
	})
}

// validateBatchSize mirrors limitSecretBatchSize plus the zod .min(1) on every batch body.
func (h *Handler) validateBatchSize(n int) error {
	if n < 1 {
		return errutil.Issues(errutil.TooSmall(errutil.SizeArray, 1, "Array must contain at least 1 element(s)", "secrets"))
	}
	if h.batchMax != nil && n > *h.batchMax {
		return errutil.Invalid(fmt.Sprintf("A batch request can include at most %d secrets. Split the secrets into multiple requests.", *h.batchMax), "secrets")
	}
	return nil
}

func (h *Handler) createMany(ctx context.Context, actor *auth.Identity, projectID, environment string, secretPath *string, items []createManyItem) (*writtenManyRes, error) {
	if err := h.validateBatchSize(len(items)); err != nil {
		return nil, err
	}
	in := &service.CreateManyInput{ProjectID: strings.TrimSpace(projectID), Environment: strings.TrimSpace(environment), SecretPath: "/"}
	if secretPath != nil {
		in.SecretPath = cleanPath(*secretPath)
	}
	for i, item := range items {
		name, err := models.ValidateName(item.SecretKey)
		if err != nil {
			return nil, errutil.Invalid(err.Error(), fmt.Sprintf("secrets.%d.secretKey", i))
		}
		comment := ""
		if item.SecretComment != nil {
			comment = strings.TrimSpace(*item.SecretComment)
		}
		if utf8.RuneCountInString(comment) > commentMaxLength {
			return nil, errutil.Invalid("Secret comment must be 10000 or fewer characters", fmt.Sprintf("secrets.%d.secretComment", i))
		}
		in.Secrets = append(in.Secrets, service.CreateManyItem{
			SecretName: name, SecretValue: trimSecretValue(item.SecretValue), SecretComment: comment,
			SkipMultilineEncoding: item.SkipMultilineEncoding, TagIDs: item.TagIDs, HasMetadata: len(item.SecretMetadata) > 0,
		})
	}
	created, err := h.secrets.CreateMany(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	out := &writtenManyRes{Secrets: make([]WrittenSecret, 0, len(created))}
	auditSecrets := make([]map[string]any, 0, len(created))
	for _, c := range created {
		tagNames := make([]string, 0, len(c.Tags))
		for _, tag := range c.Tags {
			tagNames = append(tagNames, tag.Slug)
		}
		auditSecrets = append(auditSecrets, map[string]any{
			"secretId": c.Secret.ID.String(), "secretKey": c.Secret.Key, "secretVersion": c.Secret.Version, "secretTags": tagNames,
		})
		out.Secrets = append(out.Secrets, withRotation(toWrittenSecret(in.ProjectID, in.Environment, c.Secret, c.Value, c.Comment)))
	}
	h.recorder.Audit(ctx, actor, in.ProjectID, audit.EventTypeCreateSecrets, map[string]any{
		"environment": in.Environment, "secretPath": in.SecretPath, "secrets": auditSecrets,
	})
	return out, nil
}

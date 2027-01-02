package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// ModifiedSecret is secretRawSchema extended with secretValueHidden.
type ModifiedSecret struct {
	WrittenSecret
	SecretValueHidden bool `json:"secretValueHidden"`
}

type modifiedRes struct {
	Secret ModifiedSecret `json:"secret"`
}

type deleteFields struct {
	SecretPath *string `json:"secretPath"`
	Type       string  `json:"type" enum:"shared,personal" validate:"omitempty,oneof=shared personal"`
}

type deleteV4Req struct {
	SecretName string `path:"secretName" validate:"min=1"`
	Body       struct {
		ProjectID   string `json:"projectId" validate:"required"`
		Environment string `json:"environment" validate:"required"`
		deleteFields
	}
}

type deleteV3Req struct {
	SecretName string `path:"secretName"`
	Body       struct {
		WorkspaceID *string `json:"workspaceId"`
		ProjectSlug *string `json:"projectSlug"`
		Environment string  `json:"environment" validate:"required"`
		deleteFields
	}
}

func (h *Handler) registerDeleteV4(r *route.Router) {
	route.Register(r, route.Route[deleteV4Req, modifiedRes]{
		Method: http.MethodDelete, Path: "/{secretName}", OperationID: "deleteSecretV4", Tags: []string{"Secrets"},
		Summary: "Delete secret", RateLimit: route.SecretsLimit, Auth: legacyModes,
		Handler: func(ctx context.Context, req *deleteV4Req) (*modifiedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return h.delete(ctx, actor, req.Body.ProjectID, req.Body.Environment, req.SecretName, &req.Body.deleteFields)
		},
	})
}

func (h *Handler) registerDeleteV3(r *route.Router) {
	route.Register(r, route.Route[deleteV3Req, modifiedRes]{
		Method: http.MethodDelete, Path: "/raw/{secretName}", Tags: []string{"Secrets"}, Deprecated: true,
		Summary: "Delete secret", RateLimit: route.SecretsLimit, Auth: legacyModes,
		Handler: func(ctx context.Context, req *deleteV3Req) (*modifiedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.projects.ResolveProjectID(ctx, actor.OrgID, req.Body.WorkspaceID, req.Body.ProjectSlug)
			if err != nil {
				return nil, err
			}
			return h.delete(ctx, actor, projectID, req.Body.Environment, req.SecretName, &req.Body.deleteFields)
		},
	})
}

func (h *Handler) delete(ctx context.Context, actor *auth.Identity, projectID, environment, secretName string, f *deleteFields) (*modifiedRes, error) {
	typ := models.TypeShared
	if f.Type != "" {
		typ = models.Type(f.Type)
	}
	secretPath := "/"
	if f.SecretPath != nil {
		secretPath = cleanPath(*f.SecretPath)
	}
	projectID = strings.TrimSpace(projectID)
	environment = strings.TrimSpace(environment)
	deleted, err := h.secrets.Delete(ctx, actor, &service.DeleteInput{
		ProjectID: projectID, Environment: environment, SecretPath: secretPath, SecretName: secretName, Type: typ,
	})
	if err != nil {
		return nil, err
	}
	rec := deleted.Secret
	h.recorder.Audit(ctx, actor, projectID, audit.EventTypeDeleteSecret, map[string]any{
		"environment": environment, "secretPath": secretPath, "secretId": rec.ID.String(), "secretKey": secretName,
		"secretVersion": rec.Version,
	})
	return &modifiedRes{Secret: ModifiedSecret{
		WrittenSecret:     toWrittenSecret(projectID, environment, rec, deleted.Value, deleted.Comment),
		SecretValueHidden: deleted.ValueHidden,
	}}, nil
}

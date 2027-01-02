package handler

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type deleteManyItem struct {
	SecretKey string `json:"secretKey" validate:"required"`
	Type      string `json:"type" enum:"shared,personal" validate:"omitempty,oneof=shared personal"`
}

type deleteManyBody struct {
	Environment string           `json:"environment" validate:"required"`
	SecretPath  *string          `json:"secretPath"`
	Secrets     []deleteManyItem `json:"secrets" validate:"required"`
}

type deleteManyV4Req struct {
	Body struct {
		ProjectID string `json:"projectId" validate:"required"`
		deleteManyBody
	}
}

type deleteManyV3Req struct {
	Body struct {
		WorkspaceID *string `json:"workspaceId"`
		ProjectSlug *string `json:"projectSlug"`
		deleteManyBody
	}
}

func (h *Handler) registerDeleteManyV4(r *route.Router) {
	route.Register(r, route.Route[deleteManyV4Req, modifiedManyRes]{
		Method: http.MethodDelete, Path: "/batch", OperationID: "deleteManySecretsV4", Tags: []string{"Secrets"},
		Summary: "Delete many secrets", RateLimit: route.SecretsLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *deleteManyV4Req) (*modifiedManyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return h.deleteMany(ctx, actor, req.Body.ProjectID, &req.Body.deleteManyBody)
		},
	})
}

func (h *Handler) registerDeleteManyV3(r *route.Router) {
	route.Register(r, route.Route[deleteManyV3Req, modifiedManyRes]{
		Method: http.MethodDelete, Path: "/batch/raw", Tags: []string{"Secrets"}, Deprecated: true,
		Summary: "Delete many secrets", RateLimit: route.SecretsLimit, Auth: legacyModes,
		Handler: func(ctx context.Context, req *deleteManyV3Req) (*modifiedManyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.projects.ResolveProjectID(ctx, actor.OrgID, req.Body.WorkspaceID, req.Body.ProjectSlug)
			if err != nil {
				return nil, err
			}
			return h.deleteMany(ctx, actor, projectID, &req.Body.deleteManyBody)
		},
	})
}

func (h *Handler) deleteMany(ctx context.Context, actor *auth.Identity, projectID string, body *deleteManyBody) (*modifiedManyRes, error) {
	if len(body.Secrets) == 0 {
		return nil, errutil.Issues(errutil.TooSmall(errutil.SizeArray, 1, "Array must contain at least 1 element(s)", "secrets"))
	}
	in := &service.DeleteManyInput{ProjectID: strings.TrimSpace(projectID), Environment: strings.TrimSpace(body.Environment), SecretPath: "/"}
	if body.SecretPath != nil {
		in.SecretPath = cleanPath(*body.SecretPath)
	}
	for _, item := range body.Secrets {
		typ := models.TypeShared
		if item.Type != "" {
			typ = models.Type(item.Type)
		}
		in.Secrets = append(in.Secrets, service.DeleteManyItem{SecretName: item.SecretKey, Type: typ})
	}
	// TS sorts by key before writing so concurrent batches take row locks in the same order.
	sort.SliceStable(in.Secrets, func(a, b int) bool { return in.Secrets[a].SecretName < in.Secrets[b].SecretName })

	deleted, err := h.secrets.DeleteMany(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	out := &modifiedManyRes{Secrets: make([]ModifiedSecret, 0, len(deleted))}
	auditSecrets := make([]map[string]any, 0, len(deleted))
	for _, d := range deleted {
		auditSecrets = append(auditSecrets, map[string]any{"secretId": d.Secret.ID.String(), "secretKey": d.Secret.Key, "secretVersion": d.Secret.Version})
		out.Secrets = append(out.Secrets, ModifiedSecret{
			WrittenSecret:     toWrittenSecret(in.ProjectID, in.Environment, d.Secret, d.Value, d.Comment),
			SecretValueHidden: d.ValueHidden,
		})
	}
	h.recorder.Audit(ctx, actor, in.ProjectID, audit.EventTypeDeleteSecrets, map[string]any{
		"environment": in.Environment, "secretPath": in.SecretPath, "secrets": auditSecrets,
	})
	return out, nil
}

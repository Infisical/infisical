package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type getByIDReq struct {
	SecretID        string `path:"secretId"`
	ViewSecretValue bool   `query:"viewSecretValue" default:"true"`
}

func (h *Handler) registerGetByID(r *route.Router, path, operationID string, deprecated bool) {
	route.Register(r, route.Route[getByIDReq, secretByIDRes]{
		Method: http.MethodGet, Path: path, OperationID: operationID, Tags: []string{"Secrets"}, Deprecated: deprecated,
		Summary: "Get secret by ID", RateLimit: route.SecretsLimit, Auth: noTokenModes,
		Handler: func(ctx context.Context, req *getByIDReq) (*secretByIDRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			id, err := uuid.Parse(req.SecretID)
			if err != nil {
				return nil, errutil.NotFound("Secret with ID '%s' not found", req.SecretID).WithName("GetSecretById")
			}
			// TODO(port): secret-read-activity (recordRead when viewSecretValue)
			secret, err := h.secrets.GetByID(ctx, actor, id, req.ViewSecretValue)
			if err != nil {
				return nil, err
			}
			res := &secretByIDRes{Secret: secretByID{SecretRaw: toSecretRaw(&secret.ProcessedSecret, secret.ProjectID)}}
			if !deprecated {
				res.Secret.SecretValueHidden = &res.Secret.SecretRaw.SecretValueHidden
			}
			return res, nil
		},
	})
}

type secretByIDRes struct {
	Secret secretByID `json:"secret"`
}

// secretByID shadows SecretRaw.secretValueHidden: the v3 route's schema does not include it.
type secretByID struct {
	SecretRaw
	SecretValueHidden *bool `json:"secretValueHidden,omitempty"`
}

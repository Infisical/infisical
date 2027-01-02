package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	access *service.ExternalKmsAccess
	audit  AuditLog
}

func New(access *service.ExternalKmsAccess, audit AuditLog) *Handler {
	return &Handler{access: access, audit: audit}
}

var tags = []string{"External KMS"}

type (
	externalWithInputs struct {
		externalConfig
		ProviderInput *sanitizedConfiguration `json:"providerInput,omitempty"`
	}
	externalKms struct {
		kmsKey
		External externalWithInputs `json:"external"`
	}
	externalKmsRes struct {
		ExternalKms externalKms `json:"externalKms"`
	}

	listedExternal struct {
		Provider      string  `json:"provider"`
		Status        *string `json:"status"`
		StatusDetails *string `json:"statusDetails"`
	}
	listedKms struct {
		ID          uuid.UUID      `json:"id"`
		Description *string        `json:"description"`
		IsDisabled  bool           `json:"isDisabled"`
		CreatedAt   time.Time      `json:"createdAt"`
		UpdatedAt   time.Time      `json:"updatedAt"`
		Name        string         `json:"name"`
		ExternalKms listedExternal `json:"externalKms"`
	}
	listRes struct {
		ExternalKmsList []listedKms `json:"externalKmsList"`
	}

	createReq struct {
		Body struct {
			Name        string          `json:"name" validate:"required"`
			Description *string         `json:"description"`
			Provider    json.RawMessage `json:"provider" validate:"required"`
		}
	}
	updateReq struct {
		ID   string `path:"id" validate:"required"`
		Body struct {
			Name        *string         `json:"name"`
			Description *string         `json:"description"`
			Provider    json.RawMessage `json:"provider" validate:"required"`
		}
	}
	idReq struct {
		ID string `path:"id" validate:"required"`
	}
	nameReq struct {
		Name string `path:"name" validate:"required"`
	}
)

func toExternalKms(d *service.ExternalKmsDetails, withInputs bool) externalKms {
	out := externalKms{kmsKey: toKmsKey(d.Key), External: externalWithInputs{externalConfig: toExternalConfig(d.Key.External)}}
	if withInputs {
		sanitized := sanitize(d.Inputs)
		out.External.ProviderInput = &sanitized
	}
	return out
}

// Register mounts the generic routes and the per-provider ones.
func (h *Handler) Register(r *route.Router) {
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	// TODO(port): oauth-server. The TS read routes also accept OAuth tokens; the Go auth package has no OAuth mode yet.
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[createReq, externalKmsRes]{
		Method: http.MethodPost, Path: "/",
		OperationID: "createExternalKms", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *createReq) (*externalKmsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name, err := kmsName(req.Body.Name)
			if err != nil {
				return nil, err
			}
			description, err := kmsDescription(req.Body.Description)
			if err != nil {
				return nil, err
			}
			provider, err := parseProvider(req.Body.Provider)
			if err != nil {
				return nil, err
			}
			created, err := h.access.Create(ctx, actor, service.CreateExternalKmsRequest{Name: name, Description: description, Provider: *provider})
			if err != nil {
				return nil, err
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditCreateKms, KmsID: created.Key.ID, Provider: provider.Type, Name: &name, Description: description,
			})
			if err != nil {
				return nil, err
			}
			return &externalKmsRes{ExternalKms: toExternalKms(created, false)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, externalKmsRes]{
		Method: http.MethodPatch, Path: "/{id}",
		OperationID: "updateExternalKms", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *updateReq) (*externalKmsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			input, providerType, err := updateInput(req.Body.Name, req.Body.Description, func() (*service.ProviderChanges, error) {
				var envelope struct {
					Type   string          `json:"type"`
					Inputs json.RawMessage `json:"inputs"`
				}
				if err := json.Unmarshal(req.Body.Provider, &envelope); err != nil {
					return nil, errutil.Invalid("Required", "provider")
				}
				switch envelope.Type {
				case models.ProviderAws, models.ProviderGcp, models.ProviderAzure:
				default:
					return nil, errutil.Invalid("Invalid discriminator value. Expected 'aws' | 'gcp' | 'azure'", "provider", "type")
				}
				return parseChanges(envelope.Type, envelope.Inputs, "provider", "inputs")
			})
			if err != nil {
				return nil, err
			}
			updated, err := h.access.Update(ctx, actor, req.ID, *input)
			if err != nil {
				return nil, err
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditUpdateKms, KmsID: updated.Key.ID, Provider: providerType, Name: input.Name, Description: input.Description,
			})
			if err != nil {
				return nil, err
			}
			return &externalKmsRes{ExternalKms: toExternalKms(updated, false)}, nil
		},
	})

	route.Register(r, route.Route[idReq, externalKmsRes]{
		Method: http.MethodDelete, Path: "/{id}",
		OperationID: "deleteExternalKms", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *idReq) (*externalKmsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.access.Delete(ctx, actor, req.ID, "")
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, AuditEvent{Type: AuditDeleteKms, KmsID: deleted.Key.ID, Name: &deleted.Key.Name}); err != nil {
				return nil, err
			}
			return &externalKmsRes{ExternalKms: toExternalKms(deleted, false)}, nil
		},
	})

	route.Register(r, route.Route[idReq, externalKmsRes]{
		Method: http.MethodGet, Path: "/{id}",
		OperationID: "getExternalKmsById", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *idReq) (*externalKmsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.access.Get(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, AuditEvent{Type: AuditGetKms, KmsID: found.Key.ID, Name: &found.Key.Name}); err != nil {
				return nil, err
			}
			return &externalKmsRes{ExternalKms: toExternalKms(found, true)}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listExternalKms", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, _ *route.Empty) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			keys, err := h.access.List(ctx, actor)
			if err != nil {
				return nil, err
			}
			res := &listRes{ExternalKmsList: make([]listedKms, len(keys))}
			for i, k := range keys {
				res.ExternalKmsList[i] = listedKms{
					ID: k.ID, Description: k.Description, IsDisabled: k.IsDisabled, CreatedAt: k.CreatedAt, UpdatedAt: k.UpdatedAt, Name: k.Name,
					ExternalKms: listedExternal{Provider: k.External.Provider, Status: k.External.Status, StatusDetails: k.External.StatusDetails},
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[nameReq, externalKmsRes]{
		Method: http.MethodGet, Path: "/name/{name}",
		OperationID: "getExternalKmsByName", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *nameReq) (*externalKmsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.access.GetByName(ctx, actor, req.Name)
			if err != nil {
				return nil, err
			}
			return &externalKmsRes{ExternalKms: toExternalKms(found, true)}, nil
		},
	})

	for _, provider := range []string{models.ProviderAws, models.ProviderGcp, models.ProviderAzure} {
		r.Route("/"+provider, func(r *route.Router) {
			h.registerProvider(r, provider)
			if provider == models.ProviderGcp {
				h.registerGcpKeys(r)
			}
		})
	}
}

// updateInput normalizes the name and description of an update and parses its provider changes.
func updateInput(name, description *string, changes func() (*service.ProviderChanges, error)) (*service.UpdateExternalKmsInput, string, error) {
	input := &service.UpdateExternalKmsInput{}
	if name != nil {
		normalized, err := kmsName(*name)
		if err != nil {
			return nil, "", err
		}
		input.Name = &normalized
	}
	var err error
	if input.Description, err = kmsDescription(description); err != nil {
		return nil, "", err
	}
	if input.Provider, err = changes(); err != nil {
		return nil, "", err
	}
	return input, input.Provider.Type, nil
}

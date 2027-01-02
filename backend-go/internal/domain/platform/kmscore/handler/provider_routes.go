package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type (
	providerExternal struct {
		externalConfig
		Configuration       sanitizedConfiguration `json:"configuration"`
		CredentialsHash     string                 `json:"credentialsHash,omitempty"`
		HasLegacyExternalID *bool                  `json:"hasLegacyExternalId,omitempty"`
	}
	// providerKms is the flat shape of the per-provider routes: the key with its configuration.
	providerKms struct {
		kmsKey
		ExternalKms providerExternal `json:"externalKms"`
	}

	providerCreateReq struct {
		Body struct {
			Name          string          `json:"name" validate:"required"`
			Description   *string         `json:"description"`
			Configuration json.RawMessage `json:"configuration" validate:"required"`
		}
	}
	providerUpdateReq struct {
		ID   string `path:"id" validate:"required"`
		Body struct {
			Name          *string         `json:"name"`
			Description   *string         `json:"description"`
			Configuration json.RawMessage `json:"configuration"`
		}
	}

	gcpKeysReq struct {
		Body struct {
			AuthMethod string                `json:"authMethod" validate:"required,oneof=credential kmsId" enum:"credential,kmsId"`
			Region     string                `json:"region"`
			Credential *models.GcpCredential `json:"credential"`
			KmsID      string                `json:"kmsId"`
		}
	}
	gcpKeysRes struct {
		Keys []string `json:"keys"`
	}
)

func toProviderKms(d *service.ExternalKmsDetails) (*providerKms, error) {
	hash, err := credentialsHash(d.Inputs)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the external KMS configuration").WithErrf("credentials hash: %w", err)
	}
	out := &providerKms{kmsKey: toKmsKey(d.Key), ExternalKms: providerExternal{
		externalConfig: toExternalConfig(d.Key.External), Configuration: sanitize(d.Inputs), CredentialsHash: hash,
	}}
	if d.HasLegacyExternalID {
		out.ExternalKms.HasLegacyExternalID = &d.HasLegacyExternalID
	}
	return out, nil
}

// registerProvider mounts the routes of one provider; they refuse a KMS of another.
func (h *Handler) registerProvider(r *route.Router, provider string) {
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	// TODO(port): oauth-server. The TS read routes also accept OAuth tokens; the Go auth package has no OAuth mode yet.
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	operation := func(verb string) string {
		return verb + strings.ToUpper(provider[:1]) + provider[1:] + "ExternalKms"
	}

	route.Register(r, route.Route[idReq, providerKms]{
		Method: http.MethodGet, Path: "/{id}",
		OperationID: operation("get"), Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *idReq) (*providerKms, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.access.Get(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			if actual := found.Key.External.Provider; actual != provider {
				return nil, errutil.BadRequest("KMS provider mismatch. Expected %s, got %s", provider, actual)
			}
			if err := h.audit.Record(ctx, actor, AuditEvent{Type: AuditGetKms, KmsID: found.Key.ID, Name: &found.Key.Name}); err != nil {
				return nil, err
			}
			return toProviderKms(found)
		},
	})

	route.Register(r, route.Route[providerCreateReq, providerKms]{
		Method: http.MethodPost, Path: "/",
		OperationID: operation("create"), Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *providerCreateReq) (*providerKms, error) {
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
			inputs, err := parseInputs(provider, req.Body.Configuration, "configuration")
			if err != nil {
				return nil, err
			}
			created, err := h.access.Create(ctx, actor, service.CreateExternalKmsRequest{Name: name, Description: description, Provider: *inputs})
			if err != nil {
				return nil, err
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditCreateKms, KmsID: created.Key.ID, Provider: provider, Name: &name, Description: description,
			})
			if err != nil {
				return nil, err
			}
			return toProviderKms(created)
		},
	})

	route.Register(r, route.Route[providerUpdateReq, providerKms]{
		Method: http.MethodPatch, Path: "/{id}",
		OperationID: operation("update"), Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *providerUpdateReq) (*providerKms, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			input, _, err := updateInput(req.Body.Name, req.Body.Description, func() (*service.ProviderChanges, error) {
				return parseChanges(provider, req.Body.Configuration, "configuration")
			})
			if err != nil {
				return nil, err
			}
			updated, err := h.access.Update(ctx, actor, req.ID, *input)
			if err != nil {
				return nil, err
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditUpdateKms, KmsID: updated.Key.ID, Provider: provider, Name: input.Name, Description: input.Description,
			})
			if err != nil {
				return nil, err
			}
			return toProviderKms(updated)
		},
	})

	route.Register(r, route.Route[idReq, providerKms]{
		Method: http.MethodDelete, Path: "/{id}",
		OperationID: operation("delete"), Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *idReq) (*providerKms, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.access.Delete(ctx, actor, req.ID, provider)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, AuditEvent{Type: AuditDeleteKms, KmsID: deleted.Key.ID, Name: &deleted.Key.Name}); err != nil {
				return nil, err
			}
			return toProviderKms(deleted)
		},
	})
}

// registerGcpKeys mounts POST /gcp/keys: the keys a GCP credential can see,
// the credential either sent or taken from a saved GCP KMS.
func (h *Handler) registerGcpKeys(r *route.Router) {
	route.Register(r, route.Route[gcpKeysReq, gcpKeysRes]{
		Method: http.MethodPost, Path: "/keys",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *gcpKeysReq) (*gcpKeysRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			region := strings.TrimSpace(req.Body.Region)
			if region == "" {
				return nil, errutil.Invalid("String must contain at least 1 character(s)", "region")
			}
			var credential *models.GcpCredential
			if req.Body.AuthMethod == "credential" {
				if req.Body.Credential == nil {
					return nil, errutil.Invalid("Required", "credential")
				}
				if err := req.Body.Credential.Validate("credential"); err != nil {
					return nil, err
				}
				credential = req.Body.Credential
			} else {
				kmsID := strings.TrimSpace(req.Body.KmsID)
				if kmsID == "" {
					return nil, errutil.Invalid("String must contain at least 1 character(s)", "kmsId")
				}
				saved, err := h.access.Get(ctx, actor, kmsID)
				if err != nil {
					return nil, err
				}
				if saved.Key.External.Provider != models.ProviderGcp {
					return nil, errutil.NotFound("KMS not found or not of type GCP")
				}
				credential = &saved.Inputs.Gcp.Credential
			}
			keys, err := h.access.FetchGcpKeys(ctx, actor, *credential, region)
			if err != nil {
				return nil, err
			}
			return &gcpKeysRes{Keys: keys}, nil
		},
	})
}

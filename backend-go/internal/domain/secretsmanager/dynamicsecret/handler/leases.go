package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type (
	createLeaseReq struct {
		Body struct {
			DynamicSecretName string          `json:"dynamicSecretName" validate:"required"`
			ProjectSlug       string          `json:"projectSlug" validate:"required"`
			TTL               *string         `json:"ttl"`
			Path              string          `json:"path"`
			EnvironmentSlug   string          `json:"environmentSlug" validate:"required"`
			Config            json.RawMessage `json:"config"`
		}
	}
	kubernetesConfig struct {
		Namespace *string `json:"namespace" validate:"omitempty,min=1"`
	}
	createKubernetesLeaseReq struct {
		Body struct {
			DynamicSecretName string            `json:"dynamicSecretName" validate:"required"`
			ProjectSlug       string            `json:"projectSlug" validate:"required"`
			TTL               *string           `json:"ttl"`
			Path              string            `json:"path"`
			EnvironmentSlug   string            `json:"environmentSlug" validate:"required"`
			Config            *kubernetesConfig `json:"config"`
		}
	}
	createLeaseRes struct {
		Lease         Lease         `json:"lease"`
		DynamicSecret DynamicSecret `json:"dynamicSecret"`
		Data          any           `json:"data"`
	}

	revokeLeaseReq struct {
		LeaseID string `path:"leaseId"`
		Body    struct {
			ProjectSlug     string `json:"projectSlug" validate:"required"`
			Path            string `json:"path"`
			EnvironmentSlug string `json:"environmentSlug" validate:"required"`
			IsForced        bool   `json:"isForced"`
		}
	}
	renewLeaseReq struct {
		LeaseID string `path:"leaseId"`
		Body    struct {
			TTL             *string `json:"ttl"`
			ProjectSlug     string  `json:"projectSlug" validate:"required"`
			Path            string  `json:"path"`
			EnvironmentSlug string  `json:"environmentSlug" validate:"required"`
		}
	}
	leaseRes struct {
		Lease Lease `json:"lease"`
	}

	getLeaseReq struct {
		LeaseID         string `path:"leaseId"`
		ProjectSlug     string `query:"projectSlug" validate:"required"`
		Path            string `query:"path" default:"/"`
		EnvironmentSlug string `query:"environmentSlug" validate:"required"`
	}
	leaseWithDynamicSecretRes struct {
		Lease LeaseWithDynamicSecret `json:"lease"`
	}
)

func (h *Handler) registerLeases(r *route.Router) {
	all := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	noOAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"Dynamic Secret Leases"}

	route.Register(r, route.Route[createLeaseReq, createLeaseRes]{
		Method: http.MethodPost, Path: "/leases", OperationID: "createDynamicSecretLease", Tags: tags,
		RateLimit: route.WriteLimit, Auth: noOAuth,
		Validate: func(_ context.Context, req *createLeaseReq) error {
			return validateTTL(req.Body.TTL, "ttl")
		},
		Handler: func(ctx context.Context, req *createLeaseReq) (*createLeaseRes, error) {
			b := req.Body
			var config *models.LeaseConfig
			if len(b.Config) > 0 && string(b.Config) != "null" {
				config = &models.LeaseConfig{}
				if err := json.Unmarshal(b.Config, config); err != nil {
					return nil, errutil.Invalid("Invalid lease config", "config")
				}
			}
			return h.createLease(ctx, b.DynamicSecretName, b.ProjectSlug, b.EnvironmentSlug, b.Path, b.TTL, config)
		},
	})
	route.Register(r, route.Route[createKubernetesLeaseReq, createLeaseRes]{
		Method: http.MethodPost, Path: "/leases/kubernetes", OperationID: "createKubernetesDynamicSecretLease",
		Tags: tags, RateLimit: route.WriteLimit, Auth: noOAuth,
		Validate: func(_ context.Context, req *createKubernetesLeaseReq) error {
			ttl := req.Body.TTL
			if ttl == nil || *ttl == "" {
				return nil
			}
			issue, err := models.ValidateTTL(*ttl)
			if err != nil {
				return err
			}
			// The Kubernetes route words its minimum without "a".
			if issue == "TTL must be a greater than 1min" {
				issue = "TTL must be greater than 1min"
			}
			if issue != "" {
				return errutil.Invalid(issue, "ttl")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *createKubernetesLeaseReq) (*createLeaseRes, error) {
			b := req.Body
			var config *models.LeaseConfig
			if b.Config != nil {
				config = &models.LeaseConfig{Namespace: b.Config.Namespace}
			}
			return h.createLease(ctx, b.DynamicSecretName, b.ProjectSlug, b.EnvironmentSlug, b.Path, b.TTL, config)
		},
	})
	route.Register(r, route.Route[revokeLeaseReq, leaseRes]{
		Method: http.MethodDelete, Path: "/leases/{leaseId}", OperationID: "revokeDynamicSecretLease", Tags: tags,
		RateLimit: route.WriteLimit, Auth: all, Handler: h.revokeLease,
	})
	route.Register(r, route.Route[renewLeaseReq, leaseRes]{
		Method: http.MethodPost, Path: "/leases/{leaseId}/renew", OperationID: "renewDynamicSecretLease", Tags: tags,
		RateLimit: route.WriteLimit, Auth: noOAuth,
		Validate: func(_ context.Context, req *renewLeaseReq) error {
			return validateTTL(req.Body.TTL, "ttl")
		},
		Handler: h.renewLease,
	})
	route.Register(r, route.Route[getLeaseReq, leaseWithDynamicSecretRes]{
		Method: http.MethodGet, Path: "/leases/{leaseId}", OperationID: "getDynamicSecretLease", Tags: tags,
		RateLimit: route.ReadLimit, Auth: all, Handler: h.getLease,
	})
}

func stringOrEmpty(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// parseLeaseID turns a lease ID that is not a UUID into the same 404 as an unknown one.
func parseLeaseID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, errutil.NotFound("Dynamic secret lease with ID '%s' not found", raw)
	}
	return id, nil
}

func (h *Handler) createLease(ctx context.Context, name, projectSlug, environment, path string, ttl *string, config *models.LeaseConfig) (*createLeaseRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	res, err := h.svc.CreateLease(ctx, actor, service.CreateLeaseInput{
		Location: location(projectSlug, environment, path), Name: strings.ToLower(name),
		TTL: stringOrEmpty(ttl), Config: config,
	})
	if err != nil {
		return nil, err
	}
	ds, lease := res.DynamicSecret, res.Lease
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeCreateDynamicSecretLease,
		Metadata: auditlog.CreateDynamicSecretLeaseEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretType: string(ds.Type()), DynamicSecretID: ds.ID().String(),
			ProjectID: res.ProjectID, Environment: res.Environment, SecretPath: res.SecretPath,
			LeaseID: lease.ID().String(), LeaseExternalEntityID: lease.ExternalEntityID(), LeaseExpireAt: lease.ExpireAt(),
		}})
	return &createLeaseRes{Lease: toLease(lease), DynamicSecret: toDynamicSecretWithMetadata(ds), Data: res.Data}, nil
}

func (h *Handler) revokeLease(ctx context.Context, req *revokeLeaseReq) (*leaseRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	leaseID, err := parseLeaseID(req.LeaseID)
	if err != nil {
		return nil, err
	}
	b := req.Body
	res, err := h.svc.RevokeLease(ctx, actor, service.RevokeLeaseInput{
		LeaseInput: service.LeaseInput{Location: location(b.ProjectSlug, b.EnvironmentSlug, b.Path), LeaseID: leaseID},
		IsForced:   b.IsForced,
	})
	if err != nil {
		return nil, err
	}
	ds, lease := res.DynamicSecret, res.Lease
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeDeleteDynamicSecretLease,
		Metadata: auditlog.DeleteDynamicSecretLeaseEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretType: string(ds.Type()), DynamicSecretID: ds.ID().String(),
			LeaseID: lease.ID().String(), LeaseExternalEntityID: lease.ExternalEntityID(), LeaseStatus: lease.Status(),
			Environment: res.Environment, SecretPath: res.SecretPath, ProjectID: res.ProjectID, IsForced: b.IsForced,
		}})
	return &leaseRes{Lease: toLease(lease)}, nil
}

func (h *Handler) renewLease(ctx context.Context, req *renewLeaseReq) (*leaseRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	leaseID, err := parseLeaseID(req.LeaseID)
	if err != nil {
		return nil, err
	}
	b := req.Body
	res, err := h.svc.RenewLease(ctx, actor, service.RenewLeaseInput{
		LeaseInput: service.LeaseInput{Location: location(b.ProjectSlug, b.EnvironmentSlug, b.Path), LeaseID: leaseID},
		TTL:        stringOrEmpty(b.TTL),
	})
	if err != nil {
		return nil, err
	}
	ds, lease := res.DynamicSecret, res.Lease
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeRenewDynamicSecretLease,
		Metadata: auditlog.RenewDynamicSecretLeaseEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretType: string(ds.Type()), DynamicSecretID: ds.ID().String(),
			LeaseID: lease.ID().String(), LeaseExternalEntityID: lease.ExternalEntityID(), NewLeaseExpireAt: lease.ExpireAt(),
			Environment: res.Environment, SecretPath: res.SecretPath, ProjectID: res.ProjectID,
		}})
	return &leaseRes{Lease: toLease(lease)}, nil
}

func (h *Handler) getLease(ctx context.Context, req *getLeaseReq) (*leaseWithDynamicSecretRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	leaseID, err := parseLeaseID(req.LeaseID)
	if err != nil {
		return nil, err
	}
	res, err := h.svc.GetLease(ctx, actor, service.LeaseInput{
		Location: location(req.ProjectSlug, req.EnvironmentSlug, req.Path), LeaseID: leaseID,
	})
	if err != nil {
		return nil, err
	}
	ds, lease := res.DynamicSecret, res.Lease
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeGetDynamicSecretLease,
		Metadata: auditlog.GetDynamicSecretLeaseEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretType: string(ds.Type()), DynamicSecretID: ds.ID().String(),
			LeaseID: lease.ID().String(), LeaseExternalEntityID: lease.ExternalEntityID(), LeaseExpireAt: lease.ExpireAt(),
			Environment: res.Environment, SecretPath: res.SecretPath, ProjectID: res.ProjectID,
		}})
	return &leaseWithDynamicSecretRes{Lease: LeaseWithDynamicSecret{Lease: toLease(lease), DynamicSecret: toLeaseDynamicSecret(ds)}}, nil
}

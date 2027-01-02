package handler

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type (
	deprecatedListReq struct {
		ProjectID string `query:"projectId"`
	}
	deprecatedGetReq struct {
		CaName    string `path:"caName"`
		ProjectID string `query:"projectId"`
	}
	deprecatedUpdateReq struct {
		CaName string `path:"caName"`
		Body   struct {
			ProjectID           *string `json:"projectId"`
			Name                *string `json:"name" validate:"omitempty,max=255"`
			Status              *string `json:"status" validate:"omitempty,oneof=active disabled pending-certificate" enum:"active,disabled,pending-certificate"`
			HasDeleteProtection *bool   `json:"hasDeleteProtection"`
		}
	}
	deprecatedDeleteReq struct {
		CaName string `path:"caName"`
		Body   struct {
			ProjectID string `json:"projectId"`
		}
	}
	deprecatedCreateReq struct {
		Body genericCreateBody
	}
)

func uuidIssue(value, field string) error {
	if validate.IsUUID(value) {
		return nil
	}
	return &errutil.ValidationError{Issues: []errutil.Issue{errutil.InvalidString("uuid", field)}}
}

func keySourceAudit(v *service.View) *string {
	ks := string(v.KeySource)
	return &ks
}

// RegisterDeprecatedInternal mounts /api/v1/pki/ca/internal, the name-addressed internal CA routes.
func (h *Handler) RegisterDeprecatedInternal(r *route.Router) {
	authed := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"PKI Certificate Authorities"}

	route.Register(r, route.Route[deprecatedListReq, []GenericInternalCA]{
		Method: http.MethodGet, Path: "/", Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Validate: func(_ context.Context, req *deprecatedListReq) error {
			if len(req.ProjectID) < 1 {
				return &errutil.ValidationError{Issues: []errutil.Issue{errutil.TooSmall(errutil.SizeString, 1, "Project ID required", "projectId")}}
			}
			return nil
		},
		Handler: func(ctx context.Context, req *deprecatedListReq) (*[]GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, &req.ProjectID)
			if err != nil {
				return nil, err
			}
			views, err := h.svc.List(ctx, actor, projectID, models.TypeInternal)
			if err != nil {
				return nil, err
			}
			out := make([]GenericInternalCA, len(views))
			ids := make([]string, len(views))
			for i, v := range views {
				out[i], ids[i] = toGenericInternalCA(v), v.CA.ID().String()
			}
			h.audit.Record(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeGetCas, Metadata: auditlog.GetCAsEventMetadata{CAIDs: ids}})
			return &out, nil
		},
	})

	route.Register(r, route.Route[deprecatedGetReq, GenericInternalCA]{
		Method: http.MethodGet, Path: "/{caName}", Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Validate: func(_ context.Context, req *deprecatedGetReq) error { return uuidIssue(req.ProjectID, "projectId") },
		Handler: func(ctx context.Context, req *deprecatedGetReq) (*GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, &req.ProjectID)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.FindInternalByName(ctx, actor, projectID, req.CaName)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, v.CA, auditlog.EventTypeGetCa, auditlog.GetCaEventMetadata{CAID: v.CA.ID().String(), Name: v.CA.Name()})
			res := toGenericInternalCA(v)
			return &res, nil
		},
	})

	route.Register(r, route.Route[deprecatedCreateReq, GenericInternalCA]{
		Method: http.MethodPost, Path: "/", Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Validate: func(_ context.Context, req *deprecatedCreateReq) error {
			if p := req.Body.ProjectID; p != nil {
				return uuidIssue(*p, "projectId")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *deprecatedCreateReq) (*GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			ca, keySource, err := h.createInternal(ctx, actor, projectID, &req.Body)
			if err != nil {
				return nil, err
			}
			v := &service.View{CA: ca, KeySource: keySource}
			h.record(ctx, actor, ca, auditlog.EventTypeCreateCa, auditlog.CreateCaEventMetadata{CAID: ca.ID().String(), Name: ca.Name(), KeySource: keySourceAudit(v)})
			res := toGenericInternalCA(v)
			return &res, nil
		},
	})

	route.Register(r, route.Route[deprecatedUpdateReq, GenericInternalCA]{
		Method: http.MethodPatch, Path: "/{caName}", Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *deprecatedUpdateReq) (*GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			var status *models.Status
			if req.Body.Status != nil {
				st := models.Status(*req.Body.Status)
				status = &st
			}
			v, err := h.svc.UpdateInternalByName(ctx, actor, projectID, req.CaName, req.Body.Name, status)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, v.CA, auditlog.EventTypeUpdateCa, auditlog.UpdateCaEventMetadata{CAID: v.CA.ID().String(), Name: v.CA.Name(), Status: string(v.CA.Status())})
			res := toGenericInternalCA(v)
			return &res, nil
		},
	})

	route.Register(r, route.Route[deprecatedDeleteReq, GenericInternalCA]{
		Method: http.MethodDelete, Path: "/{caName}", Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Validate: func(_ context.Context, req *deprecatedDeleteReq) error {
			return uuidIssue(req.Body.ProjectID, "projectId")
		},
		Handler: func(ctx context.Context, req *deprecatedDeleteReq) (*GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, &req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.DeleteInternalByName(ctx, actor, projectID, req.CaName)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, v.CA, auditlog.EventTypeDeleteCa, auditlog.DeleteCaEventMetadata{CAID: v.CA.ID().String(), Name: v.CA.Name(), KeySource: keySourceAudit(v)})
			res := toGenericInternalCA(v)
			return &res, nil
		},
	})
}

// externalCA is the shape an external CA takes in the v2 list: the base CA fields and the provider's configuration.
type externalCA struct {
	ID                   uuid.UUID `json:"id"`
	ProjectID            string    `json:"projectId"`
	EnableDirectIssuance bool      `json:"enableDirectIssuance"`
	Name                 string    `json:"name"`
	HasDeleteProtection  bool      `json:"hasDeleteProtection"`
	Status               string    `json:"status"`
	Type                 string    `json:"type"`
	Configuration        any       `json:"configuration"`
}

type v2ListRes struct {
	CertificateAuthorities []json.RawMessage `json:"certificateAuthorities"`
}

// RegisterV2 mounts /api/v2/pki/ca.
func (h *Handler) RegisterV2(r *route.Router) {
	route.Register(r, route.Route[genericListReq, v2ListRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listCertificateAuthoritiesV2", Tags: []string{"PKI Certificate Authorities"},
		Description: "Get Certificate Authorities", RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *genericListReq) (*v2ListRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			views, err := h.svc.ListAllTypes(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			out := v2ListRes{CertificateAuthorities: make([]json.RawMessage, 0, len(views))}
			ids := make([]string, len(views))
			for i, v := range views {
				ids[i] = v.CA.ID().String()
				var wire any = toGenericInternalCA(v)
				if !v.CA.IsInternal() {
					ca := v.CA
					wire = externalCA{
						ID: ca.ID(), ProjectID: ca.ProjectID(), EnableDirectIssuance: ca.EnableDirectIssuance(), Name: ca.Name(),
						HasDeleteProtection: ca.HasDeleteProtection(), Status: string(ca.Status()), Type: string(ca.Type()),
						Configuration: v.ExternalConfiguration,
					}
				}
				raw, err := json.Marshal(wire)
				if err != nil {
					return nil, err
				}
				out.CertificateAuthorities = append(out.CertificateAuthorities, raw)
			}
			h.audit.Record(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeGetCas, Metadata: auditlog.GetCAsEventMetadata{CAIDs: ids}})
			return &out, nil
		},
	})
}

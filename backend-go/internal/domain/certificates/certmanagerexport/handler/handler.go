// Package handler declares the Certificate Manager export route.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/certificates/certmanagerexport/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event) error
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, audit AuditLog) *Handler { return &Handler{svc: svc, audit: audit} }

type exportReq struct {
	Body struct {
		SourceProjectID string `json:"sourceProjectId" validate:"required,uuid"`
	}
}

type renamedName struct {
	OriginalName string `json:"originalName"`
	NewName      string `json:"newName"`
}

type renamedSlug struct {
	OriginalSlug string `json:"originalSlug"`
	NewSlug      string `json:"newSlug"`
}

type exportRes struct {
	SourceProjectID                string        `json:"sourceProjectId"`
	DestinationProjectID           string        `json:"destinationProjectId"`
	ExportedCertificateAuthorities int           `json:"exportedCertificateAuthorities"`
	RenamedCertificateAuthorities  []renamedName `json:"renamedCertificateAuthorities"`
	ExportedCertificatePolicies    int           `json:"exportedCertificatePolicies"`
	RenamedCertificatePolicies     []renamedName `json:"renamedCertificatePolicies"`
	ExportedCertificateProfiles    int           `json:"exportedCertificateProfiles"`
	SkippedCertificateProfiles     int           `json:"skippedCertificateProfiles"`
	RenamedCertificateProfiles     []renamedSlug `json:"renamedCertificateProfiles"`
}

func names(rs []service.Rename) []renamedName {
	out := make([]renamedName, 0, len(rs))
	for _, r := range rs {
		out = append(out, renamedName{OriginalName: r.Original, NewName: r.New})
	}
	return out
}

func resOf(r *service.Result) *exportRes {
	slugs := make([]renamedSlug, 0, len(r.RenamedCertificateProfiles))
	for _, s := range r.RenamedCertificateProfiles {
		slugs = append(slugs, renamedSlug{OriginalSlug: s.Original, NewSlug: s.New})
	}
	return &exportRes{
		SourceProjectID: r.SourceProjectID, DestinationProjectID: r.DestinationProjectID,
		ExportedCertificateAuthorities: r.ExportedCertificateAuthorities, RenamedCertificateAuthorities: names(r.RenamedCertificateAuthorities),
		ExportedCertificatePolicies: r.ExportedCertificatePolicies, RenamedCertificatePolicies: names(r.RenamedCertificatePolicies),
		ExportedCertificateProfiles: r.ExportedCertificateProfiles, SkippedCertificateProfiles: r.SkippedCertificateProfiles,
		RenamedCertificateProfiles: slugs,
	}
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[exportReq, exportRes]{
		Method: http.MethodPost, Path: "/export", OperationID: "exportCertManagerProject",
		Description: "Duplicate internal certificate authorities, certificate policies, and certificate profiles from the source project into the organization's active Certificate Manager instance. External CAs, certificates, and enrollment configs are not exported.",
		Tags:        []string{"PKI Certificate Authorities"}, Hidden: true, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *exportReq) (*exportRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.Export(ctx, actor, req.Body.SourceProjectID)
			if err != nil {
				return nil, err
			}
			res := resOf(result)
			if err := h.audit.Record(ctx, actor, res.DestinationProjectID, auditlog.Event{
				Type: auditlog.EventTypeExportCertManagerProject, Metadata: res,
			}); err != nil {
				return nil, err
			}
			return res, nil
		},
	})
}

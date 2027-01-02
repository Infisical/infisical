// Package handler exposes certificate authorities over HTTP.
// Spec: backend/src/server/routes/v1/certificate-authority-router.ts and
// backend/src/ee/routes/v1/certificate-authority-crl-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Audit records a CA route's audit log event in the CA's project.
type Audit interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event)
}

// ActiveProject resolves the Certificate Manager project a request acts on, as the TS
// inject-cert-manager-project-id plugin does: the project the request names (which must be a Certificate
// Manager project of the organization), else the organization's active-project cookie, else its only or
// default project.
type ActiveProject interface {
	Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

type Handler struct {
	svc      *service.Service
	projects ActiveProject
	audit    Audit
}

func New(svc *service.Service, projects ActiveProject, audit Audit) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit}
}

const activeProjectCookiePrefix = "infisical-cm-active-project-"

func (h *Handler) activeProject(ctx context.Context, actor *auth.Identity, explicit *string) (string, error) {
	named := ""
	if explicit != nil {
		named = *explicit
	}
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(activeProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	return h.projects.Resolve(ctx, actor, named, fromCookie)
}

// InternalCA is InternalCertificateAuthorityResponseSchema: the CA row merged with its internal row,
// whose id is replaced by the CA id.
type InternalCA struct {
	ID                                    uuid.UUID  `json:"id"`
	CreatedAt                             time.Time  `json:"createdAt"`
	UpdatedAt                             time.Time  `json:"updatedAt"`
	ProjectID                             string     `json:"projectId"`
	Status                                string     `json:"status"`
	EnableDirectIssuance                  bool       `json:"enableDirectIssuance"`
	Name                                  string     `json:"name"`
	HasDeleteProtection                   bool       `json:"hasDeleteProtection"`
	ParentCaID                            *uuid.UUID `json:"parentCaId"`
	Type                                  string     `json:"type"`
	FriendlyName                          string     `json:"friendlyName"`
	Organization                          string     `json:"organization"`
	OU                                    string     `json:"ou"`
	Country                               string     `json:"country"`
	Province                              string     `json:"province"`
	Locality                              string     `json:"locality"`
	CommonName                            string     `json:"commonName"`
	DN                                    string     `json:"dn"`
	SerialNumber                          *string    `json:"serialNumber"`
	MaxPathLength                         *int       `json:"maxPathLength"`
	KeyAlgorithm                          string     `json:"keyAlgorithm"`
	ActiveCaCertID                        *uuid.UUID `json:"activeCaCertId"`
	CrlDistributionPointUrls              []string   `json:"crlDistributionPointUrls"`
	DisableManagedCrlDistributionPointUrl bool       `json:"disableManagedCrlDistributionPointUrl"`
	IsOcspEnabled                         bool       `json:"isOcspEnabled"`
	OcspGeneration                        int64      `json:"ocspGeneration"`
	CrlValidityDays                       int        `json:"crlValidityDays"`
	RequireTemplateForIssuance            bool       `json:"requireTemplateForIssuance"`
	NotAfter                              string     `json:"notAfter"`
	NotBefore                             string     `json:"notBefore"`
}

// jsDate is how Fastify serializes a Date into a string field; a null Date becomes "".
func jsDate(t *time.Time) string {
	if t == nil {
		return ""
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func toInternalCA(ca *models.CA) InternalCA {
	in := ca.Internal()
	return InternalCA{
		ID: ca.ID(), CreatedAt: ca.CreatedAt(), UpdatedAt: ca.UpdatedAt(), ProjectID: ca.ProjectID(),
		Status: string(ca.Status()), EnableDirectIssuance: ca.EnableDirectIssuance(), Name: ca.Name(),
		HasDeleteProtection: ca.HasDeleteProtection(), ParentCaID: in.ParentCaID, Type: string(in.Type),
		FriendlyName: in.FriendlyName, Organization: in.Organization, OU: in.OU, Country: in.Country,
		Province: in.Province, Locality: in.Locality, CommonName: in.CommonName, DN: in.DN,
		SerialNumber: in.SerialNumber, MaxPathLength: in.MaxPathLength, KeyAlgorithm: in.KeyAlgorithm,
		ActiveCaCertID: in.ActiveCaCertID, CrlDistributionPointUrls: in.CrlDistributionPointUrls,
		DisableManagedCrlDistributionPointUrl: in.DisableManagedCrlDistributionPointUrl,
		IsOcspEnabled:                         in.IsOcspEnabled, OcspGeneration: in.OcspGeneration, CrlValidityDays: in.CrlValidityDays,
		RequireTemplateForIssuance: ca.TemplateRequired(), NotAfter: jsDate(in.NotAfter), NotBefore: jsDate(in.NotBefore),
	}
}

// parseCaDate accepts what `new Date(value)` accepts for the ISO-style strings clients send.
func parseCaDate(value, field string) (time.Time, error) {
	value = strings.TrimSpace(value)
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.000", "2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02"} {
		if t, err := time.Parse(layout, value); err == nil {
			return t, nil
		}
	}
	return time.Time{}, errutil.Invalid("Invalid date format", field)
}

func parseOptionalCaDate(value *string, field string) (*time.Time, error) {
	if value == nil {
		return nil, nil //nolint:nilnil // absent date
	}
	t, err := parseCaDate(*value, field)
	if err != nil {
		return nil, err
	}
	return &t, nil
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, ca *models.CA, eventType auditlog.EventType, metadata any) {
	h.audit.Record(ctx, actor, ca.ProjectID(), auditlog.Event{Type: eventType, Metadata: metadata})
}

func dnOf(ca *models.CA) string { return ca.Internal().DN }

type derCertificate []byte

func (d derCertificate) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "application/pkix-cert")
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(d)
	return err
}

type derCrl []byte

func (d derCrl) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "application/pkix-crl")
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(d)
	return err
}

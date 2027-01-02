// Package handler serves /api/v1/cert-manager/installations: the places certificate discovery found
// certificates, with their linked certificates and keystore passwords.
package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/models"
	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type ActiveProject interface {
	Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

type AuditEventType string

const (
	AuditList   AuditEventType = "get-pki-installations"
	AuditGet    AuditEventType = "get-pki-installation"
	AuditUpdate AuditEventType = "update-pki-installation"
	AuditDelete AuditEventType = "delete-pki-installation"
)

const (
	PasswordSet     = "set"
	PasswordCleared = "cleared"
)

type AuditEvent struct {
	Type           AuditEventType
	ProjectID      string
	Count          int
	InstallationID string
	Name           *string
	// PasswordChange is PasswordSet, PasswordCleared, or "" when the update left the password alone.
	PasswordChange string
}

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

type Handler struct {
	svc      *service.Service
	projects ActiveProject
	audit    AuditLog
}

func New(svc *service.Service, projects ActiveProject, audit AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit}
}

const activeProjectCookiePrefix = "infisical-cm-active-project-"

// activeProject runs on every route because the TS plugin resolves the Certificate Manager project, and
// rejects an invalid one, before any handler runs.
func (h *Handler) activeProject(ctx context.Context, explicit *string) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	named := ""
	if explicit != nil {
		named = *explicit
	}
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(activeProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	projectID, err := h.projects.Resolve(ctx, actor, named, fromCookie)
	return actor, projectID, err
}

var (
	tags  = []string{"PKI Installations"}
	modes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

type installation struct {
	ID                  uuid.UUID       `json:"id"`
	ProjectID           string          `json:"projectId"`
	LocationType        string          `json:"locationType"`
	LocationDetails     json.RawMessage `json:"locationDetails" swaggertype:"object"`
	LocationFingerprint string          `json:"locationFingerprint"`
	Name                *string         `json:"name"`
	Type                string          `json:"type"`
	Metadata            json.RawMessage `json:"metadata" swaggertype:"object"`
	LastSeenAt          time.Time       `json:"lastSeenAt"`
	CreatedAt           time.Time       `json:"createdAt"`
	UpdatedAt           time.Time       `json:"updatedAt"`
	HasKeystorePassword bool            `json:"hasKeystorePassword"`
}

func toInstallation(in *models.Installation) installation {
	metadata := in.Metadata
	if len(metadata) == 0 {
		metadata = json.RawMessage("null")
	}
	return installation{
		ID: in.ID, ProjectID: in.ProjectID, LocationType: in.LocationType, LocationDetails: in.LocationDetails,
		LocationFingerprint: in.LocationFingerprint, Name: in.Name, Type: in.Type, Metadata: metadata,
		LastSeenAt: in.LastSeenAt, CreatedAt: in.CreatedAt, UpdatedAt: in.UpdatedAt, HasKeystorePassword: in.HasKeystorePassword,
	}
}

type listedInstallation struct {
	installation
	CertificatesCount int     `json:"certificatesCount"`
	PrimaryCertName   *string `json:"primaryCertName"`
	DiscoveryName     *string `json:"discoveryName"`
}

type listReq struct {
	ProjectID     *string `query:"projectId" hidden:"true"`
	DiscoveryID   *string `query:"discoveryId" validate:"omitempty,uuid"`
	CertificateID *string `query:"certificateId" validate:"omitempty,uuid"`
	Offset        int     `query:"offset" default:"0" validate:"min=0"`
	Limit         int     `query:"limit" default:"25" validate:"min=1,max=100"`
	Search        *string `query:"search"`
}

type listRes struct {
	Installations []listedInstallation `json:"installations"`
	TotalCount    int                  `json:"totalCount"`
}

type linkedCertificate struct {
	CertificateID             uuid.UUID  `json:"certificateId"`
	FirstSeenAt               time.Time  `json:"firstSeenAt"`
	LastSeenAt                time.Time  `json:"lastSeenAt"`
	CommonName                *string    `json:"commonName"`
	SerialNumber              *string    `json:"serialNumber"`
	NotBefore                 *time.Time `json:"notBefore"`
	NotAfter                  *time.Time `json:"notAfter"`
	Status                    *string    `json:"status"`
	DeletedAt                 *time.Time `json:"deletedAt"`
	FriendlyName              *string    `json:"friendlyName"`
	FingerprintSha256         *string    `json:"fingerprintSha256"`
	SubjectOrganization       *string    `json:"subjectOrganization"`
	SubjectOrganizationalUnit *string    `json:"subjectOrganizationalUnit"`
	SubjectCountry            *string    `json:"subjectCountry"`
	SubjectState              *string    `json:"subjectState"`
	SubjectLocality           *string    `json:"subjectLocality"`
}

type connectionRef struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

type installationDetail struct {
	installation
	DiscoveryName *string             `json:"discoveryName"`
	Connection    *connectionRef      `json:"connection"`
	Certificates  []linkedCertificate `json:"certificates"`
}

type idReq struct {
	InstallationID string `path:"installationId" validate:"uuid"`
}

// keystorePassword tells an absent field (leave the password alone) from null (clear it).
type keystorePassword struct {
	Present bool
	Value   *string
}

func (k *keystorePassword) UnmarshalJSON(data []byte) error {
	k.Present = true
	if bytes.Equal(data, []byte("null")) {
		return nil
	}
	return json.Unmarshal(data, &k.Value)
}

type updateBody struct {
	Name             *string          `json:"name" validate:"omitempty,max=255"`
	KeystorePassword keystorePassword `json:"keystorePassword" swaggertype:"string"`
}

type updateReq struct {
	InstallationID string     `path:"installationId" validate:"uuid"`
	Body           updateBody `body:""`
}

func validateUpdate(_ context.Context, r *updateReq) error {
	if v := r.Body.KeystorePassword.Value; v != nil {
		switch n := len(utf16.Encode([]rune(*v))); {
		case n < 1:
			return errutil.Issues(errutil.TooSmall(errutil.SizeString, 1, "", "keystorePassword"))
		case n > 1024:
			return errutil.Issues(errutil.TooBig(errutil.SizeString, 1024, "", "keystorePassword"))
		}
	}
	return nil
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listPkiInstallations", Tags: tags,
		Description: "List PKI certificate installations", RateLimit: route.ReadLimit, Auth: modes, Handler: h.list,
	})
	route.Register(r, route.Route[idReq, installationDetail]{
		Method: http.MethodGet, Path: "/{installationId}", OperationID: "getPkiInstallation", Tags: tags,
		Description: "Get a PKI certificate installation by ID with linked certificates", RateLimit: route.ReadLimit, Auth: modes, Handler: h.get,
	})
	route.Register(r, route.Route[updateReq, installation]{
		Method: http.MethodPatch, Path: "/{installationId}", OperationID: "updatePkiInstallation", Tags: tags,
		Description: "Update a PKI certificate installation", RateLimit: route.WriteLimit, Auth: modes, Validate: validateUpdate, Handler: h.update,
	})
	route.Register(r, route.Route[idReq, installation]{
		Method: http.MethodDelete, Path: "/{installationId}", OperationID: "deletePkiInstallation", Tags: tags,
		Description: "Delete a PKI certificate installation", RateLimit: route.WriteLimit, Auth: modes, Handler: h.delete,
	})
}

func optionalUUID(raw *string) *uuid.UUID {
	if raw == nil {
		return nil
	}
	id := uuid.MustParse(*raw)
	return &id
}

func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, projectID, err := h.activeProject(ctx, req.ProjectID)
	if err != nil {
		return nil, err
	}
	in := service.ListInput{
		ProjectID: projectID, DiscoveryID: optionalUUID(req.DiscoveryID), CertificateID: optionalUUID(req.CertificateID),
		Offset: req.Offset, Limit: req.Limit,
	}
	if req.Search != nil {
		in.Search = *req.Search
	}
	found, total, err := h.svc.List(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	if err := h.audit.Record(ctx, actor, AuditEvent{Type: AuditList, ProjectID: projectID, Count: total}); err != nil {
		return nil, err
	}
	out := &listRes{Installations: make([]listedInstallation, 0, len(found)), TotalCount: total}
	for _, l := range found {
		out.Installations = append(out.Installations, listedInstallation{
			installation: toInstallation(&l.Installation), CertificatesCount: l.CertificatesCount,
			PrimaryCertName: l.PrimaryCertName, DiscoveryName: l.DiscoveryName,
		})
	}
	return out, nil
}

func (h *Handler) get(ctx context.Context, req *idReq) (*installationDetail, error) {
	actor, _, err := h.activeProject(ctx, nil)
	if err != nil {
		return nil, err
	}
	detail, connection, err := h.svc.Get(ctx, actor, uuid.MustParse(req.InstallationID))
	if err != nil {
		return nil, err
	}
	if err := h.audit.Record(ctx, actor, AuditEvent{
		Type: AuditGet, ProjectID: detail.ProjectID, InstallationID: detail.ID.String(), Name: detail.Name,
	}); err != nil {
		return nil, err
	}
	out := &installationDetail{
		installation: toInstallation(&detail.Installation), DiscoveryName: detail.DiscoveryName,
		Certificates: make([]linkedCertificate, 0, len(detail.Certificates)),
	}
	if connection != nil {
		out.Connection = &connectionRef{ID: connection.ID, Name: connection.Name}
	}
	for _, c := range detail.Certificates {
		out.Certificates = append(out.Certificates, linkedCertificate(c))
	}
	return out, nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*installation, error) {
	actor, _, err := h.activeProject(ctx, nil)
	if err != nil {
		return nil, err
	}
	password := req.Body.KeystorePassword
	updated, err := h.svc.Update(ctx, actor, service.UpdateInput{
		ID: uuid.MustParse(req.InstallationID), Name: req.Body.Name,
		Password: service.PasswordChange{Set: password.Present, Value: password.Value},
	})
	if err != nil {
		return nil, err
	}
	event := AuditEvent{Type: AuditUpdate, ProjectID: updated.ProjectID, InstallationID: updated.ID.String(), Name: updated.Name}
	switch {
	case password.Present && password.Value == nil:
		event.PasswordChange = PasswordCleared
	case password.Present:
		event.PasswordChange = PasswordSet
	}
	if err := h.audit.Record(ctx, actor, event); err != nil {
		return nil, err
	}
	out := toInstallation(updated)
	return &out, nil
}

func (h *Handler) delete(ctx context.Context, req *idReq) (*installation, error) {
	actor, _, err := h.activeProject(ctx, nil)
	if err != nil {
		return nil, err
	}
	deleted, err := h.svc.Delete(ctx, actor, uuid.MustParse(req.InstallationID))
	if err != nil {
		return nil, err
	}
	if err := h.audit.Record(ctx, actor, AuditEvent{
		Type: AuditDelete, ProjectID: deleted.ProjectID, InstallationID: deleted.ID.String(), Name: deleted.Name,
	}); err != nil {
		return nil, err
	}
	out := toInstallation(deleted)
	return &out, nil
}

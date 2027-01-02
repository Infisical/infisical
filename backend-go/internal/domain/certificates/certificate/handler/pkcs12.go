package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type pkcs12Body struct {
	Password *string `json:"password" validate:"required" doc:"The password for the PKCS12 keystore."`
	Alias    *string `json:"alias" validate:"required" doc:"The alias for the certificate in the keystore."`
}

type pkcs12Req struct {
	ID   string `path:"id" validate:"uuid"`
	Body pkcs12Body
}

type deprecatedPkcs12Req struct {
	SerialNumber string `path:"serialNumber"`
	Body         pkcs12Body
}

// validate reports every issue at once, as Zod does. The v1 route trims the alias and caps it at 255
// characters; the deprecated one takes it as sent.
func (b *pkcs12Body) validate(trimAndCapAlias bool) error {
	var issues []errutil.Issue
	if problems := validate.PKCS12PasswordPolicy.Problems(*b.Password); len(problems) > 0 {
		for _, p := range problems {
			issues = append(issues, errutil.Custom(p, "password"))
		}
	}
	alias := *b.Alias
	if trimAndCapAlias {
		alias = strings.TrimSpace(alias)
		*b.Alias = alias
	}
	if len([]rune(alias)) < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "Alias is required", "alias"))
	}
	if trimAndCapAlias && len([]rune(alias)) > 255 {
		issues = append(issues, errutil.TooBig(errutil.SizeString, 255, "", "alias"))
	}
	if len(issues) > 0 {
		return errutil.Issues(issues...)
	}
	return nil
}

// Pkcs12File is the keystore download.
type Pkcs12File struct {
	data     []byte
	filename string
}

var unsafeFilenameChars = regexp.MustCompile(`[^\w.-]`)

func newPkcs12File(data []byte, serialNumber string) *Pkcs12File {
	return &Pkcs12File{data: data, filename: "certificate-" + unsafeFilenameChars.ReplaceAllString(serialNumber, "_") + ".p12"}
}

func (f Pkcs12File) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="`+f.filename+`"`)
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(f.data)
	return err
}

func (h *Handler) registerPkcs12(r *route.Router) {
	route.Register(r, route.Route[pkcs12Req, Pkcs12File]{
		Method: http.MethodPost, Path: "/{id}/pkcs12", OperationID: "exportCertificatePkcs12", Tags: tags,
		Description: "Download certificate in PKCS12 format", RateLimit: route.WriteLimit, Auth: allModes,
		Validate: func(_ context.Context, req *pkcs12Req) error { return req.Body.validate(true) },
		Handler: func(ctx context.Context, req *pkcs12Req) (*Pkcs12File, error) {
			id := uuid.MustParse(req.ID)
			keystore, actor, err := h.exportPkcs12(ctx, service.Lookup{ID: &id}, req.Body)
			if err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, string(telemetrymodels.EventCertificateExported), map[string]any{
				"format": "pkcs12", "orgId": actor.OrgID.String(), "projectId": keystore.Certificate.ProjectID(),
			})
			addNoCacheHeaders(ctx)
			return newPkcs12File(keystore.Data, keystore.Certificate.SerialNumber()), nil
		},
	})
}

func (h *Handler) registerDeprecatedPkcs12(r *route.Router) {
	route.Register(r, route.Route[deprecatedPkcs12Req, Pkcs12File]{
		Method: http.MethodPost, Path: "/{serialNumber}/pkcs12", Tags: tags,
		Description: "Download certificate in PKCS12 format", RateLimit: route.WriteLimit,
		Auth:     route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *deprecatedPkcs12Req) error { return req.Body.validate(false) },
		Handler: func(ctx context.Context, req *deprecatedPkcs12Req) (*Pkcs12File, error) {
			keystore, _, err := h.exportPkcs12(ctx, service.Lookup{SerialNumber: req.SerialNumber}, req.Body)
			if err != nil {
				return nil, err
			}
			addNoCacheHeaders(ctx)
			return newPkcs12File(keystore.Data, req.SerialNumber), nil
		},
	})
}

func (h *Handler) exportPkcs12(ctx context.Context, lookup service.Lookup, body pkcs12Body) (*service.Keystore, *auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, nil, err
	}
	keystore, err := h.svc.ExportPKCS12(ctx, actor, lookup, *body.Password, *body.Alias)
	if err != nil {
		return nil, nil, err
	}
	cert := keystore.Certificate
	err = h.recordEvent(ctx, actor, cert.ProjectID(), auditlog.EventTypeExportCertPkcs12, auditlog.GetCertBodyEventMetadata{
		CertID: cert.ID().String(), Cn: cert.CommonName(), SerialNumber: cert.SerialNumber(),
		ApplicationID: idString(cert.ApplicationID()), ApplicationName: keystore.ApplicationName,
	})
	if err != nil {
		return nil, nil, err
	}
	return keystore, actor, nil
}

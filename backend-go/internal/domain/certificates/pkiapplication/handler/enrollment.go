package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	telemetry "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Spec: backend/src/server/routes/v1/pki-application-enrollment-routers/{api,est,acme}-enrollment-router.ts.

const enrollmentPath = "/{applicationId}/profiles/{profileId}/enrollment"

type (
	enrollmentRes struct {
		ApplicationID uuid.UUID `json:"applicationId"`
		ProfileID     uuid.UUID `json:"profileId"`
	}
	apiEnrollmentWire struct {
		ID              uuid.UUID `json:"id"`
		AutoRenew       bool      `json:"autoRenew"`
		RenewBeforeDays *int      `json:"renewBeforeDays"`
	}
	setAPIEnrollmentReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		ProfileID     uuid.UUID `path:"profileId"`
		Body          struct {
			AutoRenew       *bool `json:"autoRenew"`
			RenewBeforeDays *int  `json:"renewBeforeDays" validate:"omitempty,min=1,max=365"`
		}
	}
	setAPIEnrollmentRes struct {
		enrollmentRes
		API apiEnrollmentWire `json:"api"`
	}
	estEnrollmentWire struct {
		ID                           uuid.UUID `json:"id"`
		DisableBootstrapCAValidation bool      `json:"disableBootstrapCaValidation"`
	}
	setESTEnrollmentReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		ProfileID     uuid.UUID `path:"profileId"`
		Body          struct {
			Passphrase                   string  `json:"passphrase" validate:"required,min=8"`
			DisableBootstrapCAValidation *bool   `json:"disableBootstrapCaValidation"`
			CAChain                      *string `json:"caChain"`
		}
	}
	setESTEnrollmentRes struct {
		enrollmentRes
		EST estEnrollmentWire `json:"est"`
	}
	acmeEnrollmentWire struct {
		ID                           uuid.UUID `json:"id"`
		SkipDNSOwnershipVerification bool      `json:"skipDnsOwnershipVerification"`
		SkipEabBinding               bool      `json:"skipEabBinding"`
	}
	setACMEEnrollmentReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		ProfileID     uuid.UUID `path:"profileId"`
		Body          struct {
			SkipDNSOwnershipVerification *bool `json:"skipDnsOwnershipVerification"`
			SkipEabBinding               *bool `json:"skipEabBinding"`
		}
	}
	setACMEEnrollmentRes struct {
		enrollmentRes
		ACME acmeEnrollmentWire `json:"acme"`
	}
	revealEabRes struct {
		enrollmentRes
		EabKid    string `json:"eabKid"`
		EabSecret string `json:"eabSecret"`
	}
)

func isSet(b *bool) bool { return b != nil && *b }

func (h *Handler) enrollmentRef(ctx context.Context, applicationID, profileID uuid.UUID) (*auth.Identity, service.EnrollmentRef, error) {
	actor, projectID, err := h.project(ctx)
	if err != nil {
		return nil, service.EnrollmentRef{}, err
	}
	return actor, service.EnrollmentRef{ProjectID: projectID, ApplicationID: applicationID, ProfileID: profileID}, nil
}

func (h *Handler) enrollmentTelemetry(ctx context.Context, actor *auth.Identity, event telemetry.Event, projectID, method string) {
	h.recorder.Telemetry(ctx, actor, event, map[string]any{"orgId": actor.OrgID.String(), "projectId": projectID, "enrollmentMethod": method})
}

func (h *Handler) registerEnrollment(r *route.Router, mw []func(http.Handler) http.Handler) {
	route.Register(r, route.Route[setAPIEnrollmentReq, setAPIEnrollmentRes]{
		Method: http.MethodPut, Path: enrollmentPath + "/api", OperationID: "setPkiApplicationApiEnrollment", Tags: tags,
		Description: "Enable or update the API enrollment method for a profile on an application.",
		RateLimit:   route.WriteLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *setAPIEnrollmentReq) (*setAPIEnrollmentRes, error) {
			actor, ref, err := h.enrollmentRef(ctx, req.ApplicationID, req.ProfileID)
			if err != nil {
				return nil, err
			}
			change, err := h.svc.SetAPIEnrollment(ctx, actor, ref, service.APIEnrollmentInput{AutoRenew: isSet(req.Body.AutoRenew), RenewBeforeDays: req.Body.RenewBeforeDays})
			if err != nil {
				return nil, err
			}
			api := change.API
			h.recorder.Audit(ctx, actor, ref.ProjectID, auditlog.Event{Type: auditlog.EventTypeSetPkiApplicationApiEnrollment, Metadata: auditlog.SetPkiApplicationApiEnrollmentEventMetadata{
				ApplicationID: ref.ApplicationID.String(), ApplicationName: change.ApplicationName, ProfileID: ref.ProfileID.String(),
				AutoRenew: api.AutoRenew, RenewBeforeDays: api.RenewBeforeDays,
			}})
			h.enrollmentTelemetry(ctx, actor, telemetry.EventEnrollmentMethodConfigured, ref.ProjectID, models.EnrollmentMethodAPI)
			return &setAPIEnrollmentRes{
				enrollmentRes: enrollmentRes{ApplicationID: ref.ApplicationID, ProfileID: ref.ProfileID},
				API:           apiEnrollmentWire{ID: api.ID, AutoRenew: api.AutoRenew, RenewBeforeDays: api.RenewBeforeDays},
			}, nil
		},
	})
	h.registerClearEnrollment(r, mw, models.EnrollmentMethodAPI, "clearPkiApplicationApiEnrollment",
		"Disable the API enrollment method for a profile on an application.",
		func(m auditlog.ClearPkiApplicationApiEnrollmentEventMetadata) auditlog.Event {
			return auditlog.Event{Type: auditlog.EventTypeClearPkiApplicationApiEnrollment, Metadata: m}
		})

	route.Register(r, route.Route[setESTEnrollmentReq, setESTEnrollmentRes]{
		Method: http.MethodPut, Path: enrollmentPath + "/est", OperationID: "setPkiApplicationEstEnrollment", Tags: tags,
		Description: "Enable or update the EST enrollment method for a profile on an application.",
		RateLimit:   route.WriteLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *setESTEnrollmentReq) (*setESTEnrollmentRes, error) {
			actor, ref, err := h.enrollmentRef(ctx, req.ApplicationID, req.ProfileID)
			if err != nil {
				return nil, err
			}
			change, err := h.svc.SetESTEnrollment(ctx, actor, ref, service.ESTEnrollmentInput{
				Passphrase: req.Body.Passphrase, DisableBootstrapCAValidation: isSet(req.Body.DisableBootstrapCAValidation), CAChain: req.Body.CAChain,
			})
			if err != nil {
				return nil, err
			}
			est := change.EST
			h.recorder.Audit(ctx, actor, ref.ProjectID, auditlog.Event{Type: auditlog.EventTypeSetPkiApplicationEstEnrollment, Metadata: auditlog.SetPkiApplicationEstEnrollmentEventMetadata{
				ApplicationID: ref.ApplicationID.String(), ApplicationName: change.ApplicationName, ProfileID: ref.ProfileID.String(),
				DisableBootstrapCAValidation: est.DisableBootstrapCAValidation,
			}})
			h.enrollmentTelemetry(ctx, actor, telemetry.EventEnrollmentMethodConfigured, ref.ProjectID, models.EnrollmentMethodEST)
			return &setESTEnrollmentRes{
				enrollmentRes: enrollmentRes{ApplicationID: ref.ApplicationID, ProfileID: ref.ProfileID},
				EST:           estEnrollmentWire{ID: est.ID, DisableBootstrapCAValidation: est.DisableBootstrapCAValidation},
			}, nil
		},
	})
	h.registerClearEnrollment(r, mw, models.EnrollmentMethodEST, "clearPkiApplicationEstEnrollment",
		"Disable the EST enrollment method for a profile on an application.",
		func(m auditlog.ClearPkiApplicationApiEnrollmentEventMetadata) auditlog.Event {
			return auditlog.Event{Type: auditlog.EventTypeClearPkiApplicationEstEnrollment, Metadata: auditlog.ClearPkiApplicationEstEnrollmentEventMetadata(m)}
		})

	route.Register(r, route.Route[setACMEEnrollmentReq, setACMEEnrollmentRes]{
		Method: http.MethodPut, Path: enrollmentPath + "/acme", OperationID: "setPkiApplicationAcmeEnrollment", Tags: tags,
		Description: "Enable or update the ACME enrollment method for a profile on an application.",
		RateLimit:   route.WriteLimit, Auth: authAll(), Middleware: mw,
		Validate: func(_ context.Context, req *setACMEEnrollmentReq) error {
			if isSet(req.Body.SkipDNSOwnershipVerification) && isSet(req.Body.SkipEabBinding) {
				return errutil.Invalid("skipDnsOwnershipVerification and skipEabBinding cannot both be enabled — pick at most one.", "skipEabBinding")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *setACMEEnrollmentReq) (*setACMEEnrollmentRes, error) {
			actor, ref, err := h.enrollmentRef(ctx, req.ApplicationID, req.ProfileID)
			if err != nil {
				return nil, err
			}
			change, err := h.svc.SetACMEEnrollment(ctx, actor, ref, service.ACMEEnrollmentInput{
				SkipDNSOwnershipVerification: isSet(req.Body.SkipDNSOwnershipVerification), SkipEabBinding: isSet(req.Body.SkipEabBinding),
			})
			if err != nil {
				return nil, err
			}
			acme := change.ACME
			h.recorder.Audit(ctx, actor, ref.ProjectID, auditlog.Event{Type: auditlog.EventTypeSetPkiApplicationAcmeEnrollment, Metadata: auditlog.SetPkiApplicationAcmeEnrollmentEventMetadata{
				ApplicationID: ref.ApplicationID.String(), ApplicationName: change.ApplicationName, ProfileID: ref.ProfileID.String(),
				SkipDNSOwnershipVerification: acme.SkipDNSOwnershipVerification, SkipEabBinding: acme.SkipEabBinding,
			}})
			h.enrollmentTelemetry(ctx, actor, telemetry.EventEnrollmentMethodConfigured, ref.ProjectID, models.EnrollmentMethodACME)
			return &setACMEEnrollmentRes{
				enrollmentRes: enrollmentRes{ApplicationID: ref.ApplicationID, ProfileID: ref.ProfileID},
				ACME:          acmeEnrollmentWire{ID: acme.ID, SkipDNSOwnershipVerification: acme.SkipDNSOwnershipVerification, SkipEabBinding: acme.SkipEabBinding},
			}, nil
		},
	})
	h.registerClearEnrollment(r, mw, models.EnrollmentMethodACME, "clearPkiApplicationAcmeEnrollment",
		"Disable the ACME enrollment method for a profile on an application.",
		func(m auditlog.ClearPkiApplicationApiEnrollmentEventMetadata) auditlog.Event {
			return auditlog.Event{Type: auditlog.EventTypeClearPkiApplicationAcmeEnrollment, Metadata: auditlog.ClearPkiApplicationAcmeEnrollmentEventMetadata(m)}
		})

	route.Register(r, route.Route[appProfileReq, revealEabRes]{
		Method: http.MethodPost, Path: enrollmentPath + "/acme/eab/reveal", OperationID: "revealPkiApplicationAcmeEabSecret", Tags: tags,
		Description: "Reveal the ACME EAB secret for a profile on an application.",
		RateLimit:   route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *appProfileReq) (*revealEabRes, error) {
			actor, ref, err := h.enrollmentRef(ctx, req.ApplicationID, req.ProfileID)
			if err != nil {
				return nil, err
			}
			secret, err := h.svc.RevealACMEEabSecret(ctx, actor, ref)
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, ref.ProjectID, auditlog.Event{Type: auditlog.EventTypeRevealPkiApplicationAcmeEabSecret, Metadata: auditlog.RevealPkiApplicationAcmeEabSecretEventMetadata{
				ApplicationID: ref.ApplicationID.String(), ApplicationName: secret.ApplicationName, ProfileID: ref.ProfileID.String(),
			}})
			return &revealEabRes{
				enrollmentRes: enrollmentRes{ApplicationID: ref.ApplicationID, ProfileID: ref.ProfileID},
				EabKid:        secret.KeyID, EabSecret: secret.Secret,
			}, nil
		},
	})

	route.Register(r, route.Route[appProfileReq, enrollmentRes]{
		Method: http.MethodPost, Path: enrollmentPath + "/acme/eab/rotate", OperationID: "rotatePkiApplicationAcmeEabSecret", Tags: tags,
		Description: "Rotate the ACME EAB secret for a profile on an application.",
		RateLimit:   route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *appProfileReq) (*enrollmentRes, error) {
			actor, ref, err := h.enrollmentRef(ctx, req.ApplicationID, req.ProfileID)
			if err != nil {
				return nil, err
			}
			name, err := h.svc.RotateACMEEabSecret(ctx, actor, ref)
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, ref.ProjectID, auditlog.Event{Type: auditlog.EventTypeRotatePkiApplicationAcmeEabSecret, Metadata: auditlog.RotatePkiApplicationAcmeEabSecretEventMetadata{
				ApplicationID: ref.ApplicationID.String(), ApplicationName: name, ProfileID: ref.ProfileID.String(),
			}})
			return &enrollmentRes{ApplicationID: ref.ApplicationID, ProfileID: ref.ProfileID}, nil
		},
	})
}

// registerClearEnrollment mounts DELETE .../enrollment/<method>; every clear route has the same shape.
func (h *Handler) registerClearEnrollment(r *route.Router, mw []func(http.Handler) http.Handler, method, operationID, description string,
	event func(auditlog.ClearPkiApplicationApiEnrollmentEventMetadata) auditlog.Event) {
	route.Register(r, route.Route[appProfileReq, enrollmentRes]{
		Method: http.MethodDelete, Path: enrollmentPath + "/" + method, OperationID: operationID, Tags: tags,
		Description: description, RateLimit: route.WriteLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *appProfileReq) (*enrollmentRes, error) {
			actor, ref, err := h.enrollmentRef(ctx, req.ApplicationID, req.ProfileID)
			if err != nil {
				return nil, err
			}
			name, err := h.svc.ClearEnrollment(ctx, actor, ref, method)
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, ref.ProjectID, event(auditlog.ClearPkiApplicationApiEnrollmentEventMetadata{
				ApplicationID: ref.ApplicationID.String(), ApplicationName: name, ProfileID: ref.ProfileID.String(),
			}))
			h.enrollmentTelemetry(ctx, actor, telemetry.EventEnrollmentMethodRemoved, ref.ProjectID, method)
			return &enrollmentRes{ApplicationID: ref.ApplicationID, ProfileID: ref.ProfileID}, nil
		},
	})
}

package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	telemetry "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Spec: backend/src/server/routes/v1/pki-application-enrollment-routers/scep-enrollment-router.ts.

type (
	setSCEPEnrollmentReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		ProfileID     uuid.UUID `path:"profileId"`
		Body          struct {
			ChallengeType                 *string    `json:"challengeType" validate:"omitempty,oneof=static dynamic microsoft-intune"`
			ChallengePassword             *string    `json:"challengePassword"`
			IncludeCACertInResponse       *bool      `json:"includeCaCertInResponse"`
			AllowCertBasedRenewal         *bool      `json:"allowCertBasedRenewal"`
			DynamicChallengeExpiryMinutes *int       `json:"dynamicChallengeExpiryMinutes" validate:"omitempty,min=5,max=1440"`
			DynamicChallengeMaxPending    *int       `json:"dynamicChallengeMaxPending" validate:"omitempty,min=1,max=1000"`
			ValidationConnectionID        *uuid.UUID `json:"validationConnectionId"`
			SignRAWithCA                  *bool      `json:"signRaWithCa"`
		}
	}
	scepEnrollmentRef struct {
		ID            uuid.UUID `json:"id"`
		ChallengeType string    `json:"challengeType"`
	}
	setSCEPEnrollmentRes struct {
		enrollmentRes
		SCEP scepEnrollmentRef `json:"scep"`
	}
)

func (h *Handler) registerSCEPEnrollment(r *route.Router, mw []func(http.Handler) http.Handler) {
	route.Register(r, route.Route[setSCEPEnrollmentReq, setSCEPEnrollmentRes]{
		Method: http.MethodPut, Path: enrollmentPath + "/scep", OperationID: "setPkiApplicationScepEnrollment", Tags: tags,
		Description: "Enable or update the SCEP enrollment method for a profile on an application.",
		RateLimit:   route.WriteLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *setSCEPEnrollmentReq) (*setSCEPEnrollmentRes, error) {
			actor, ref, err := h.enrollmentRef(ctx, req.ApplicationID, req.ProfileID)
			if err != nil {
				return nil, err
			}
			body := req.Body
			in := service.SCEPEnrollmentInput{
				Settings: models.SCEPSettings{
					IncludeCACertInResponse:       body.IncludeCACertInResponse == nil || *body.IncludeCACertInResponse,
					AllowCertBasedRenewal:         body.AllowCertBasedRenewal,
					DynamicChallengeExpiryMinutes: body.DynamicChallengeExpiryMinutes,
					DynamicChallengeMaxPending:    body.DynamicChallengeMaxPending,
					ValidationConnectionID:        body.ValidationConnectionID,
				},
				SignRAWithCA: body.SignRAWithCA,
			}
			if body.ChallengeType != nil {
				in.Settings.ChallengeType = models.ScepChallengeType(*body.ChallengeType)
			}
			if body.ChallengePassword != nil {
				in.ChallengePassword = *body.ChallengePassword
			}
			change, err := h.svc.SetSCEPEnrollment(ctx, actor, ref, in)
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, ref.ProjectID, auditlog.Event{Type: auditlog.EventTypeSetPkiApplicationScepEnrollment, Metadata: auditlog.SetPkiApplicationScepEnrollmentEventMetadata{
				ApplicationID: ref.ApplicationID.String(), ApplicationName: change.ApplicationName, ProfileID: ref.ProfileID.String(),
				ChallengeType: string(change.SCEP.ChallengeType), SignRaWithCA: change.SCEP.SignRAWithCA,
			}})
			h.enrollmentTelemetry(ctx, actor, telemetry.EventEnrollmentMethodConfigured, ref.ProjectID, models.EnrollmentMethodSCEP)
			return &setSCEPEnrollmentRes{
				enrollmentRes: enrollmentRes{ApplicationID: ref.ApplicationID, ProfileID: ref.ProfileID},
				SCEP:          scepEnrollmentRef{ID: change.SCEP.ID, ChallengeType: string(change.SCEP.ChallengeType)},
			}, nil
		},
	})
	h.registerClearEnrollment(r, mw, models.EnrollmentMethodSCEP, "clearPkiApplicationScepEnrollment",
		"Disable the SCEP enrollment method for a profile on an application.",
		func(m auditlog.ClearPkiApplicationApiEnrollmentEventMetadata) auditlog.Event {
			return auditlog.Event{Type: auditlog.EventTypeClearPkiApplicationScepEnrollment, Metadata: auditlog.ClearPkiApplicationScepEnrollmentEventMetadata(m)}
		})
}

package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	msaehandler "github.com/infisical/api/internal/domain/certificates/msautoenrollment/handler"
	msaeservice "github.com/infisical/api/internal/domain/certificates/msautoenrollment/service"
	"github.com/infisical/api/internal/platform/errutil"
)

func init() {
	var handler *msaehandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/msautoenrollment",
		Build: func(ctx context.Context, w *Wiring) error {
			handler = msaehandler.New(msaeservice.New(ctx, w.Logger, &msaeservice.Deps{Enrollments: msaeEnrollments{w}}))
			return nil
		},
		Mount: func(w *Wiring) {
			handler.Register(w.Router)
		},
	})
}

// TODO(port): pki-applications — the application's profile binding is read directly until that unit exposes a service.
type msaeEnrollments struct{ w *Wiring }

func (e msaeEnrollments) Enabled(ctx context.Context, applicationID, profileID uuid.UUID) (bool, error) {
	var enabled bool
	err := e.w.Infra.DB.Replica().QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM pki_application_profiles ap JOIN pki_certificate_profiles p ON p.id = ap."profileId"
			WHERE ap."applicationId" = @applicationId AND ap."profileId" = @profileId
				AND ap."microsoftAutoenrollmentConfigId" IS NOT NULL AND p."caId" IS NOT NULL)`,
		pgx.NamedArgs{"applicationId": applicationID, "profileId": profileID}).Scan(&enabled)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find Microsoft autoenrollment configuration").WithErrf("msaeEnrollments.Enabled(profile=%s): %w", profileID, err)
	}
	return enabled, nil
}

package server

import (
	"net/http"
	"os"

	"github.com/infisical/api/internal/platform/bootstrap"
	"github.com/infisical/api/internal/platform/requestid"
	"github.com/infisical/api/internal/platform/webui"
)

// runModeRoutes limits an instance that is not in the api run mode to
// /api/status, so liveness and readiness probes keep working while none of the
// product API is served (backend/src/server/routes/api-routes.ts).
func runModeRoutes(next http.Handler) (http.Handler, error) {
	// TODO(port): config-env. INFISICAL_RUN_MODES is not in config.Config yet.
	runModes, err := bootstrap.ParseRunModes(os.Getenv("INFISICAL_RUN_MODES"))
	if err != nil {
		return nil, err
	}
	if runModes.API() {
		return next, nil
	}
	return statusOnly(next), nil
}

func statusOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		isProbe := r.Method == http.MethodGet || r.Method == http.MethodHead
		if isProbe && r.URL.Path == "/api/status" {
			next.ServeHTTP(w, r)
			return
		}
		webui.NotFound(w, r, requestid.FromContext)
	})
}

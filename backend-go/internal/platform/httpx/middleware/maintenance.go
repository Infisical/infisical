package middlewares

import (
	"errors"
	"net/http"
)

var errMaintenanceMode = errors.New("Infisical is in maintenance mode. Please try again later.") //nolint:staticcheck // TS message, logged only

// MaintenanceMode refuses writes while MAINTENANCE_MODE is on. GET requests, the
// auth check, and machine identity login and token renewal stay available. The TS
// plugin throws a plain Error, so the client sees a masked 500.
func MaintenanceMode(writeError func(http.ResponseWriter, *http.Request, error)) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			url := r.URL.RequestURI()
			isMachineAuth := r.Method == http.MethodPost &&
				(url == "/api/v1/auth/universal-auth/login" || url == "/api/v1/auth/token/renew")
			if !isMachineAuth && url != "/api/v1/auth/checkAuth" && r.Method != http.MethodGet {
				writeError(w, r, errMaintenanceMode)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

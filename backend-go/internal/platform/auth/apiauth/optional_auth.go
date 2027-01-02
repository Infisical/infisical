package apiauth

import (
	"net/http"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
)

// OptionalAuth ports inject-identity.ts for a public route that reads req.actor when one is present:
// a request without a credential passes through anonymous, and a bad credential is still refused.
func (a *ApiAuthenticator) OptionalAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userAgent := r.Header.Get("User-Agent")
		httpInfo := &auth.HTTPInfo{
			IPAddress:     getRealIP(r),
			UserAgent:     userAgent,
			UserAgentType: auditlog.GetUserAgentType(userAgent),
		}
		ctx := auth.WithHTTPInfo(r.Context(), httpInfo)

		identity, err := a.Authenticate(ctx, r)
		if err == nil && identity != nil {
			err = a.checkActor(ctx, identity, ActorChecks{})
		}
		if err != nil {
			a.writeAuthError(w, r, err)
			return
		}
		if identity != nil {
			identity.IPAddress = httpInfo.IPAddress
			identity.UserAgent = httpInfo.UserAgent
			identity.UserAgentType = httpInfo.UserAgentType
			ctx = auth.WithIdentity(ctx, identity)
		}
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

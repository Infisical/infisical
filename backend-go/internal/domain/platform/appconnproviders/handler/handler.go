// Package handler declares the provider-specific lookup routes under /api/v1/app-connections/<app>.
// The list/get/create/update/delete routes of each provider belong to the app-connections core capability.
package handler

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	lookups *service.Lookups
}

func New(lookups *service.Lookups) *Handler { return &Handler{lookups: lookups} }

type connectionReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
}

// connectionID parses an ID the route validation already accepted.
func connectionID(raw string) uuid.UUID { return uuid.MustParse(raw) }

// sessionAuth is verifyAuth([AuthMode.JWT, AuthMode.OAUTH]), what most lookup routes accept.
func sessionAuth() route.AuthSpec { return route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth) }

// Register mounts every provider's lookup routes; r is rooted at /api/v1/app-connections.
func (h *Handler) Register(r *route.Router) {
	for prefix, register := range map[string]func(*route.Router){
		"/hasura-cloud":  h.registerHasuraCloud,
		"/heroku":        h.registerHeroku,
		"/humanitec":     h.registerHumanitec,
		"/keeper":        h.registerKeeper,
		"/laravel-forge": h.registerLaravelForge,
		"/litellm":       h.registerLiteLLM,
	} {
		r.Route(prefix, register)
	}
}

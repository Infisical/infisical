// Package handler declares the provider-specific lookup routes under /api/v1/app-connections/<app>.
package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	lookups *service.Lookups
	crud    *service.CRUD
	audit   CRUDRecorder
}

func New(lookups *service.Lookups) *Handler { return &Handler{lookups: lookups} }

type connectionReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
}

// connectionID parses an ID the route validation already accepted.
func connectionID(raw string) uuid.UUID { return uuid.MustParse(raw) }

// sessionAuth is verifyAuth([AuthMode.JWT, AuthMode.OAUTH]), what most lookup routes accept.
func sessionAuth() route.AuthSpec { return route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth) }

// machineAuth also admits machine identities, for the lookups certificate tooling calls.
func machineAuth() route.AuthSpec {
	return route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
}

// Register mounts every provider's lookup routes; r is rooted at /api/v1/app-connections.
func (h *Handler) Register(r *route.Router) {
	if h.crud != nil {
		for _, provider := range service.Providers {
			r.Route("/"+string(provider.App), func(sub *route.Router) { h.registerProvider(sub, provider) })
		}
	}
	for prefix, register := range map[string]func(*route.Router){
		"/1password":             h.registerOnePassword,
		"/hashicorp-vault":       h.registerHCVault,
		"/hasura-cloud":          h.registerHasuraCloud,
		"/heroku":                h.registerHeroku,
		"/humanitec":             h.registerHumanitec,
		"/jenkins":               h.registerJenkins,
		"/keeper":                h.registerKeeper,
		"/laravel-forge":         h.registerLaravelForge,
		"/ldap":                  h.registerLDAP,
		"/litellm":               h.registerLiteLLM,
		"/netlify":               h.registerNetlify,
		"/northflank":            h.registerNorthflank,
		"/nutanix-prism-central": h.registerNutanixPrismCentral,
		"/oci":                   h.registerOCI,
		"/octopus-deploy":        h.registerOctopusDeploy,
		"/powerdns":              h.registerPowerDNS,
		"/okta":                  h.registerOkta,
		"/ona":                   h.registerOna,
		"/open-router":           h.registerOpenRouter,
		"/openai":                h.registerOpenAI,
		"/palo-alto-networks":    h.registerPaloAltoNetworks,
		"/portainer":             h.registerPortainer,
		"/qovery":                h.registerQovery,
		"/railway":               h.registerRailway,
		"/render":                h.registerRender,
		"/rundeck":               h.registerRundeck,
		"/salesforce":            h.registerSalesforce,
		"/snowflake":             h.registerSnowflake,
		"/spacelift":             h.registerSpacelift,
		"/supabase":              h.registerSupabase,
		"/teamcity":              h.registerTeamCity,
		"/terraform-cloud":       h.registerTerraformCloud,
		"/travis-ci":             h.registerTravisCI,
		"/trigger-dev":           h.registerTriggerDev,
		"/ultradns":              h.registerUltraDNS,
		"/venafi":                h.registerVenafi,
		"/vercel":                h.registerVercel,
		"/windmill":              h.registerWindmill,
		"/zabbix":                h.registerZabbix,
	} {
		r.Route(prefix, register)
	}
}

// lookup declares one GET lookup route: read rate limit, the actor resolved before list runs.
func lookup[Req, Res any](r *route.Router, path, operationID string, authSpec route.AuthSpec, list func(ctx context.Context, actor *auth.Identity, req *Req) (*Res, error)) {
	route.Register(r, lookupRoute(path, operationID, authSpec, list))
}

func lookupRoute[Req, Res any](path, operationID string, authSpec route.AuthSpec, list func(ctx context.Context, actor *auth.Identity, req *Req) (*Res, error)) route.Route[Req, Res] {
	return route.Route[Req, Res]{
		Method:      http.MethodGet,
		Path:        path,
		OperationID: operationID,
		RateLimit:   route.ReadLimit,
		Auth:        authSpec,
		Handler: func(ctx context.Context, req *Req) (*Res, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return list(ctx, actor, req)
		},
	}
}

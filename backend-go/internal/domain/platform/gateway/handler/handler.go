// Package handler exposes gateways, gateway pools and relays over HTTP.
// Spec: backend/src/domains/platform/gateway/ee/router, mounted from backend/src/server/routes/v{1,2,3}/gateway-routers.ts.
package handler

import (
	"context"
	resourceauthhandler "github.com/infisical/api/internal/domain/platform/resourceauth/handler"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"regexp"

	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// AuditLog records an event for the request's actor. Routes record after the service call succeeds.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// slugName applies slugSchema({ min: 1, max: 32, field: "name" }).
func slugName(name string) (string, error) {
	if err := errutil.Issues(slugIssues("name", &name, 32)...); err != nil {
		return "", err
	}
	return name, nil
}

// authMethodWire renders the auth method of a gateway or relay; nothing configured is null.
func authMethodWire(view any) any {
	if v, ok := view.(*resourceauth.AuthMethodView); ok {
		if v == nil {
			return nil
		}
		return resourceauthhandler.NewAuthMethodView(v)
	}
	return view
}

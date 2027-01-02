package azureadcs

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderAzureADCS

var option = regexp.MustCompile(`(?i)<option\s+value="([^"]+)"`)

type response struct {
	Templates []string `json:"templates"`
}

func init() {
	endpoint := credschema.Required("adcsUrl", "ADCS URL required")
	username := credschema.Required("username", "Username required")
	password := credschema.Required("password", "Password required")
	endpoint.Max, username.Max, password.Max = 255, 255, 255
	endpoint.Check = func(value any) string {
		text, ok := value.(string)
		if !ok || !strings.HasPrefix(text, "https://") {
			return "ADCS URL must use HTTPS"
		}
		return ""
	}
	registry.Register(registry.Definition{App: provider, OptionName: "Azure ADCS", Validate: validate, Routes: routes,
		Methods: []registry.Method{{Method: "username-password", Name: "Username and Password",
			Credentials: credschema.Object{Fields: []credschema.Field{endpoint, username, password,
				{Name: "sslRejectUnauthorized", Kind: credschema.Bool, Optional: true},
				{Name: "sslCertificate", Kind: credschema.String, Trim: true, Optional: true}}},
			Sanitized: []string{"username", "adcsUrl", "sslRejectUnauthorized", "sslCertificate"},
		}},
	})
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	if in.GatewayID != nil {
		return nil, gatewayUnavailable()
	}
	client, err := newClient(deps, in.Credentials)
	if err != nil {
		return nil, err
	}
	defer client.close()
	for _, path := range []string{"/certsrv/certrqus.asp", "/certsrv/certfnsh.asp", "/certsrv/default.asp", "/certsrv/"} {
		status, body, err := client.get(ctx, path)
		if errors.Is(err, egress.ErrBlocked) {
			return nil, errutil.BadRequest("Local IPs not allowed as URL")
		}
		if err != nil {
			continue
		}
		switch status {
		case http.StatusOK:
			body = strings.ToLower(body)
			for _, marker := range []string{"certificate services", "request a certificate", "certsrv", "certificate template", "web enrollment"} {
				if strings.Contains(body, marker) {
					return clean(in.Credentials), nil
				}
			}
		case http.StatusUnauthorized:
			return nil, validationFailure("Authentication failed. Please verify your credentials are correct.")
		case http.StatusForbidden:
			return nil, validationFailure("Access denied. Your account may not have permission to access ADCS web enrollment.")
		}
	}
	return nil, validationFailure("Could not connect to ADCS server. Please verify the server URL and that Web Enrollment is enabled.")
}

func clean(creds models.Credentials) models.Credentials {
	out := maps.Clone(creds)
	if _, ok := out["sslRejectUnauthorized"]; !ok {
		out["sslRejectUnauthorized"] = true
	}
	if out.String("sslCertificate") == "" {
		delete(out, "sslCertificate")
	}
	return out
}

func validationFailure(message string) error {
	return errutil.BadRequest("Failed to validate Azure ADCS connection: %s", message)
}

func gatewayUnavailable() error {
	return errutil.NotImplemented("Azure ADCS gateway routing is not available in this build yet").WithShownMessage()
}

func routes(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, response]{
		Method: http.MethodGet, Path: "/{connectionId}/adcs-templates", OperationID: "listAdcsTemplates",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*response, error) {
			conn, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			if conn.GatewayID != nil || conn.GatewayPoolID != nil {
				return nil, gatewayUnavailable()
			}
			client, err := newClient(deps.Deps, conn.Credentials)
			if err != nil {
				return nil, err
			}
			defer client.close()
			status, body, err := client.get(ctx, "/certsrv/certrqxt.asp")
			if errors.Is(err, egress.ErrBlocked) {
				return nil, errutil.BadRequest("Local IPs not allowed as URL")
			}
			if err != nil || status != http.StatusOK {
				return nil, errutil.InternalServer("Failed to list Azure ADCS templates")
			}
			return &response{Templates: templates(body)}, nil
		},
	})
}

func templates(body string) []string {
	items := []string{}
	seen := map[string]bool{}
	for _, m := range option.FindAllStringSubmatch(body, -1) {
		parts := strings.Split(m[1], ";")
		if len(parts) >= 2 && parts[1] != "" && !seen[parts[1]] {
			seen[parts[1]] = true
			items = append(items, parts[1])
		}
	}
	return items
}

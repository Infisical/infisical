package azuredns

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/azureauth"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	provider = models.ProviderAzureDNS
	arm      = "https://management.azure.com"
)

var client = azureauth.Client{Scope: arm + "/.default"}

type zone struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func init() {
	subscription := azureauth.ID("subscriptionId", "Subscription ID")
	secret, managed := azureauth.SecretMethod(subscription), azureauth.ManagedMethod(subscription)
	secret.Sanitized, managed.Sanitized = []string{"tenantId", "subscriptionId"}, []string{"tenantId", "subscriptionId"}
	secret.Credentials.Fields = []credschema.Field{secret.Credentials.Fields[2], secret.Credentials.Fields[0], secret.Credentials.Fields[1], subscription, secret.Credentials.Fields[3]}
	for _, method := range []*registry.Method{&secret, &managed} {
		for i := range method.Credentials.Fields {
			f := &method.Credentials.Fields[i]
			if pattern := f.Pattern; pattern != nil {
				f.Pattern, f.Min, f.Max = nil, 0, 0
				f.Check = func(value any) string {
					text, ok := value.(string)
					if !ok || !pattern.MatchString(text) {
						return "Invalid GUID format"
					}
					return ""
				}
			} else if f.Name == "clientSecret" {
				f.MinMsg, f.Max, f.MaxMsg = "Client secret required", 256, "Client secret cannot exceed 256 characters"
			}
		}
	}
	d := client.Definition(provider, secret, managed)
	d.Validate, d.Routes = validate, routes
	registry.Register(d)
}

func zonesURL(creds models.Credentials) string {
	return arm + "/subscriptions/" + creds.String("subscriptionId") + "/providers/Microsoft.Network/dnszones?api-version=2018-05-01"
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	out, err := client.Validate(ctx, deps, in)
	if err != nil {
		var domain *errutil.Error
		if errors.As(err, &domain) && domain.Status >= 500 {
			return nil, err
		}
		return nil, errutil.BadRequest("Failed to validate credentials: %s", azureauth.TokenErrorDetail(err))
	}
	if token := out.String("accessToken"); token != "" {
		if err := azureauth.Get(ctx, deps, zonesURL(out), "Bearer "+token, nil); err != nil {
			return nil, errutil.BadRequest("Failed to validate credentials: %s", azureauth.ErrorDetail(err))
		}
	}
	return in.Credentials, nil
}

func routes(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, []zone]{
		Method: http.MethodGet, Path: "/{connectionId}/azure-dns-zones", OperationID: "listAzureDnsZones",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*[]zone, error) {
			conn, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			out, err := client.Exchange(ctx, deps.Deps, &registry.ValidateInput{Method: conn.Method, Credentials: conn.Credentials,
				ConnectionID: conn.ID, OrgID: conn.OrgID, ProjectID: conn.ProjectID}, false)
			if err != nil {
				var domain *errutil.Error
				if errors.As(err, &domain) && domain.Status == http.StatusNotImplemented {
					return nil, err
				}
				return nil, errutil.BadRequest("Failed to list Azure DNS zones: %s", azureauth.TokenErrorDetail(err))
			}
			return list(ctx, deps.Deps, zonesURL(conn.Credentials), out.String("accessToken"))
		},
	})
}

func list(ctx context.Context, deps *registry.Deps, endpoint, token string) (*[]zone, error) {
	zones := []zone{}
	seen := map[string]bool{}
	for endpoint != "" {
		if !strings.HasPrefix(endpoint, arm+"/") || seen[endpoint] {
			return nil, errutil.BadRequest("Unable to list Azure DNS zones")
		}
		seen[endpoint] = true
		var page struct {
			Value []zone `json:"value"`
			Next  string `json:"nextLink"`
		}
		if err := azureauth.Get(ctx, deps, endpoint, "Bearer "+token, &page); err != nil {
			return nil, errutil.BadRequest("Failed to list Azure DNS zones: %s", azureauth.ErrorDetail(err))
		}
		zones = append(zones, page.Value...)
		endpoint = page.Next
	}
	return &zones, nil
}

package gcp

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	secretManager      = "secretmanager.googleapis.com"
	certificateManager = "certificatemanager.googleapis.com"
	cloudDNS           = "dns.googleapis.com"
)

type project struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}
type googleProject struct {
	ProjectID string
	Name      string
}
type location struct {
	LocationID  string `json:"locationId"`
	DisplayName string `json:"displayName"`
}
type certificateMap struct {
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
}
type zone struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	DNSName string `json:"dnsName"`
}
type managedZone struct {
	Name       string
	DNSName    string
	Visibility string
}

type page struct {
	Projects        []googleProject
	Locations       []location
	CertificateMaps []certificateMap
	ManagedZones    []managedZone
	NextPageToken   string
}

func getPages[T any](ctx context.Context, deps *registry.Deps, token, endpoint, sizeParam, api, projectID string, pick func(page) []T) ([]T, error) {
	h := http.Header{"Authorization": {"Bearer " + token}, "Accept-Encoding": {"application/json"}}
	q := url.Values{sizeParam: {"100"}}
	out := []T{}
	for range 10 {
		var data page
		if err := discoveryPage(ctx, deps, endpoint+"?"+q.Encode(), h, api, projectID, &data); err != nil {
			return nil, err
		}
		out = append(out, pick(data)...)
		if data.NextPageToken == "" || data.NextPageToken == q.Get("pageToken") {
			break
		}
		q.Set("pageToken", data.NextPageToken)
	}
	return out, nil
}

func discoveryPage(ctx context.Context, deps *registry.Deps, endpoint string, h http.Header, api, projectID string, data *page) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, http.NoBody)
	if err != nil {
		return err
	}
	req.Header = h
	res, err := deps.HTTPClient.Do(req)
	if err != nil {
		if errors.Is(err, egress.ErrBlocked) {
			return errutil.BadRequest("%s", egress.URLRefusedMessage)
		}
		return errutil.BadRequest("%s request failed: Network Error", api)
	}
	defer res.Body.Close() //nolint:errcheck // This request only reads the response body.
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return json.NewDecoder(res.Body).Decode(data)
	}

	var body struct {
		Error struct {
			Message string
			Details []struct{ Reason string }
			Errors  []struct{ Reason string }
		}
	}
	message := (&registry.ResponseError{Status: res.StatusCode}).Error()
	if err := json.NewDecoder(res.Body).Decode(&body); err == nil && body.Error.Message != "" {
		message = body.Error.Message
	}
	scope := "your GCP project"
	if projectID != "" {
		scope = "GCP project \"" + projectID + "\""
	}
	switch res.StatusCode {
	case http.StatusForbidden:
		disabled := strings.Contains(message, "has not been used in project")
		for _, detail := range body.Error.Details {
			disabled = disabled || detail.Reason == "SERVICE_DISABLED"
		}
		for _, detail := range body.Error.Errors {
			disabled = disabled || detail.Reason == "accessNotConfigured"
		}
		if disabled {
			return errutil.BadRequest("The %s API is not enabled on %s. Enable it in the Google Cloud console and try again.", api, scope)
		}
		return errutil.BadRequest("The connection's service account does not have access to %s via the %s API. Grant it the required roles on that project and try again.", scope, api)
	case http.StatusNotFound:
		return errutil.BadRequest("%s was not found. Verify the project ID.", scope)
	default:
		return errutil.BadRequest("%s request failed: %s", api, message)
	}
}

func listProjects(ctx context.Context, deps *registry.Deps, token, service string) ([]project, error) {
	projects, err := getPages(ctx, deps, token, "https://cloudresourcemanager.googleapis.com/v1/projects", "pageSize", "Cloud Resource Manager", "", func(p page) []googleProject { return p.Projects })
	if err != nil {
		return nil, err
	}
	h := http.Header{"Authorization": {"Bearer " + token}, "Accept-Encoding": {"application/json"}}
	out := []project{}
	for _, p := range projects {
		var enabled struct{ State string }
		endpoint := "https://serviceusage.googleapis.com/v1/projects/" + url.PathEscape(p.ProjectID) + "/services/" + service
		if _, err := registry.REST(ctx, deps, http.MethodGet, endpoint, h, nil, &enabled); err == nil && enabled.State == "ENABLED" {
			out = append(out, project{ID: p.ProjectID, Name: p.Name})
		}
	}
	if service != secretManager {
		slices.SortStableFunc(out, func(a, b project) int { return cmp.Compare(a.Name, b.Name) })
	}
	return out, nil
}

func locations(ctx context.Context, deps *registry.Deps, token, service, projectID string) ([]location, error) {
	api := "Certificate Manager"
	if service == secretManager {
		api = "Secret Manager"
	}
	items, err := getPages(ctx, deps, token, "https://"+service+"/v1/projects/"+url.PathEscape(projectID)+"/locations", "pageSize", api, projectID, func(p page) []location { return p.Locations })
	if err != nil {
		return nil, err
	}
	if service == secretManager {
		slices.SortStableFunc(items, func(a, b location) int { return cmp.Compare(a.DisplayName, b.DisplayName) })
		return items, nil
	}
	out := make([]location, 0, len(items))
	for _, item := range items {
		if item.LocationID == "" {
			continue
		}
		if item.DisplayName == "" {
			item.DisplayName = item.LocationID
		}
		out = append(out, item)
	}
	slices.SortStableFunc(out, func(a, b location) int {
		if a.LocationID == b.LocationID {
			return 0
		}
		if a.LocationID == "global" {
			return -1
		}
		if b.LocationID == "global" {
			return 1
		}
		return cmp.Compare(a.LocationID, b.LocationID)
	})
	return out, nil
}

func listMaps(ctx context.Context, deps *registry.Deps, token, projectID string) ([]certificateMap, error) {
	items, err := getPages(ctx, deps, token, "https://"+certificateManager+"/v1/projects/"+url.PathEscape(projectID)+"/locations/global/certificateMaps", "pageSize", "Certificate Manager", projectID, func(p page) []certificateMap { return p.CertificateMaps })
	if err != nil {
		return nil, err
	}
	out := make([]certificateMap, 0, len(items))
	for _, item := range items {
		item.Name = item.Name[strings.LastIndexByte(item.Name, '/')+1:]
		if item.Name != "" {
			out = append(out, item)
		}
	}
	slices.SortStableFunc(out, func(a, b certificateMap) int { return cmp.Compare(a.Name, b.Name) })
	return out, nil
}

func listZones(ctx context.Context, deps *registry.Deps, token, projectID string) ([]zone, error) {
	path := "/dns/v1/projects/" + url.PathEscape(projectID) + "/managedZones"
	items, err := getPages(ctx, deps, token, "https://"+cloudDNS+path, "maxResults", "Cloud DNS", projectID, func(p page) []managedZone { return p.ManagedZones })
	if err != nil {
		return nil, err
	}
	out := make([]zone, 0, len(items))
	for _, item := range items {
		if item.Visibility != "private" {
			out = append(out, zone{ID: "projects/" + projectID + "/managedZones/" + item.Name, Name: item.Name, DNSName: strings.TrimSuffix(item.DNSName, ".")})
		}
	}
	slices.SortStableFunc(out, func(a, b zone) int { return cmp.Compare(a.DNSName, b.DNSName) })
	return out, nil
}

type locationsRequest struct {
	ConnectionID string  `path:"connectionId"`
	ProjectID    *string `query:"projectId"`
}
type projectRequest struct {
	ConnectionID string `path:"connectionId"`
	ProjectID    string `query:"gcpProjectId" validate:"required"`
}

var projectPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{4,28}[a-z0-9]$`)

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	jwt := route.Auth(auth.AuthModeJWT)
	oauth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	for _, config := range []struct {
		path, operation, service string
		modes                    route.AuthSpec
	}{
		{"secret-manager-projects", "listGcpSecretManagerProjects", secretManager, oauth},
		{"certificate-manager-projects", "listGcpCertificateManagerProjects", certificateManager, jwt},
		{"cloud-dns-projects", "listGcpCloudDnsProjects", cloudDNS, jwt},
	} {
		route.Register(r, route.Route[registry.LookupRequest, []project]{
			Method: http.MethodGet, Path: "/{connectionId}/" + config.path, OperationID: config.operation, Auth: config.modes, RateLimit: route.ReadLimit,
			Handler: func(ctx context.Context, req *registry.LookupRequest) (*[]project, error) {
				return lookup(ctx, deps, req, config.service == secretManager, func(token string) ([]project, error) { return listProjects(ctx, deps.Deps, token, config.service) })
			},
		})
	}
	route.Register(r, route.Route[locationsRequest, []location]{
		Method: http.MethodGet, Path: "/{connectionId}/secret-manager-project-locations", OperationID: "listGcpSecretManagerProjectLocations", Auth: oauth, RateLimit: route.ReadLimit,
		Validate: func(_ context.Context, req *locationsRequest) error {
			if req.ProjectID == nil {
				return errutil.Invalid("Required", "projectId")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *locationsRequest) (*[]location, error) {
			return lookup(ctx, deps, &registry.LookupRequest{ConnectionID: req.ConnectionID}, true, func(token string) ([]location, error) {
				return locations(ctx, deps.Deps, token, secretManager, *req.ProjectID)
			})
		},
	})
	projectLookup(r, deps, "certificate-manager-locations", "listGcpCertificateManagerLocations", func(ctx context.Context, deps *registry.Deps, token, id string) ([]location, error) {
		return locations(ctx, deps, token, certificateManager, id)
	})
	projectLookup(r, deps, "certificate-maps", "listGcpCertificateMaps", listMaps)
	projectLookup(r, deps, "cloud-dns-zones", "listGcpCloudDnsZones", listZones)
}

func projectLookup[T any](r *route.Router, deps *registry.RouteDeps, path, operation string, fetch func(context.Context, *registry.Deps, string, string) ([]T, error)) {
	route.Register(r, route.Route[projectRequest, []T]{
		Method: http.MethodGet, Path: "/{connectionId}/" + path, OperationID: operation, Auth: route.Auth(auth.AuthModeJWT), RateLimit: route.ReadLimit,
		Validate: func(_ context.Context, req *projectRequest) error {
			req.ProjectID = strings.TrimSpace(req.ProjectID)
			if !projectPattern.MatchString(req.ProjectID) {
				return errutil.Invalid("Invalid GCP project ID", "gcpProjectId")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *projectRequest) (*[]T, error) {
			return lookup(ctx, deps, &registry.LookupRequest{ConnectionID: req.ConnectionID}, false, func(token string) ([]T, error) { return fetch(ctx, deps.Deps, token, req.ProjectID) })
		},
	})
}

func lookup[T any](ctx context.Context, deps *registry.RouteDeps, req *registry.LookupRequest, emptyOnError bool, fetch func(string) ([]T, error)) (*[]T, error) {
	connection, err := req.Connect(ctx, deps, provider)
	if err != nil {
		return nil, err
	}
	token, err := accessToken(ctx, deps, connection)
	var appErr *errutil.Error
	if errors.As(err, &appErr) && appErr.Status == http.StatusNotImplemented {
		return nil, err
	}
	var out []T
	if err == nil {
		out, err = fetch(token)
	}
	if err != nil && !emptyOnError {
		return nil, err
	}
	if out == nil {
		out = []T{}
	}
	return &out, nil
}

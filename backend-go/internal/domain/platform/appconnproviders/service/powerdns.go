package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// The Authoritative Server always reports this id; only a proxy fronting several servers differs.
const powerDNSDefaultServerID = "localhost"

type powerDNSCredentials struct {
	APIURL                string `json:"apiUrl"`
	APIKey                string `json:"apiKey"`
	ServerID              string `json:"serverId"`
	SSLCertificate        string `json:"sslCertificate"`
	SSLRejectUnauthorized *bool  `json:"sslRejectUnauthorized"`
}

type PowerDNSZone struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ListPowerDNSZones lists the server's zones, skipping any without an id or name.
func (l *Lookups) ListPowerDNSZones(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]PowerDNSZone, error) {
	var credentials powerDNSCredentials
	if _, err := l.connectDirect(ctx, actor, models.AppPowerDns, connectionID, &credentials); err != nil {
		return nil, err
	}
	tlsConfig, err := customTLS(credentials.SSLCertificate, credentials.SSLRejectUnauthorized)
	if err != nil {
		return nil, err
	}
	serverID := credentials.ServerID
	if serverID == "" {
		serverID = powerDNSDefaultServerID
	}

	var raw json.RawMessage
	err = l.doJSON(ctx, httpCall{
		URL:     trimTrailingSlash(credentials.APIURL) + "/api/v1/servers/" + url.PathEscape(serverID) + "/zones",
		Headers: map[string]string{"X-API-Key": credentials.APIKey},
		TLS:     tlsConfig,
	}, &raw)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to list PowerDNS zones", "error", err)
		return nil, errutil.BadRequest("Failed to list PowerDNS zones: %s", powerDNSErrorMessage(err))
	}

	var listed []PowerDNSZone
	if json.Unmarshal(raw, &listed) != nil {
		return []PowerDNSZone{}, nil
	}
	zones := make([]PowerDNSZone, 0, len(listed))
	for _, zone := range listed {
		if zone.ID != "" && zone.Name != "" {
			zones = append(zones, zone)
		}
	}
	return zones, nil
}

func powerDNSErrorMessage(err error) string {
	var failed *statusError
	if !errors.As(err, &failed) {
		return requestMessage(err)
	}
	switch failed.Status {
	case http.StatusUnauthorized:
		return "PowerDNS rejected the API key"
	case http.StatusNotFound:
		return "PowerDNS returned 404. Verify the API URL and Server ID, and that the PowerDNS API is enabled"
	}
	var body struct {
		Error *string `json:"error"`
	}
	if json.Unmarshal(failed.Body, &body) == nil && body.Error != nil {
		return *body.Error
	}
	return failed.Error()
}

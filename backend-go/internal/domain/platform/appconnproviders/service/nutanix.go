package service

import (
	"context"
	"crypto/tls"
	"fmt"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	nutanixDefaultPort  = 9440
	nutanixMethodAPIKey = "api-key"
)

type nutanixCredentials struct {
	Hostname              string `json:"hostname"`
	Port                  *int   `json:"port"`
	APIKey                string `json:"apiKey"`
	Username              string `json:"username"`
	Password              string `json:"password"`
	SSLCertificate        string `json:"sslCertificate"`
	SSLRejectUnauthorized *bool  `json:"sslRejectUnauthorized"`
}

type NutanixCluster struct {
	ID   string
	Name string
}

// ListNutanixClusters lists the first hundred clusters Prism Central manages.
func (l *Lookups) ListNutanixClusters(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]NutanixCluster, error) {
	var credentials nutanixCredentials
	connection, err := l.connectDirect(ctx, actor, models.AppNutanixPrismCentral, connectionID, &credentials)
	if err != nil {
		return nil, err
	}
	tlsConfig, err := customTLS(credentials.SSLCertificate, credentials.SSLRejectUnauthorized)
	if err != nil {
		return nil, err
	}
	if tlsConfig == nil {
		tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	tlsConfig.ServerName = credentials.Hostname

	// Nutanix uses NTNX-Request-Id for idempotency, so it must be unique per request.
	headers := map[string]string{"NTNX-Request-Id": uuid.NewString()}
	if connection.Method == nutanixMethodAPIKey {
		headers["X-ntnx-api-key"] = credentials.APIKey
	} else {
		headers = mergeHeaders(headers, basic(credentials.Username, credentials.Password))
	}
	port := nutanixDefaultPort
	if credentials.Port != nil {
		port = *credentials.Port
	}

	var body struct {
		Data []struct {
			ExtID string `json:"extId"`
			Name  string `json:"name"`
		} `json:"data"`
	}
	err = l.doJSON(ctx, httpCall{
		URL:         fmt.Sprintf("https://%s:%d/api/clustermgmt/v4.2/config/clusters?$limit=100", credentials.Hostname, port),
		Headers:     headers,
		TLS:         tlsConfig,
		NoRedirects: true,
	}, &body)
	if err != nil {
		return nil, errutil.BadRequest("Failed to fetch Nutanix clusters: %s", requestMessage(err))
	}
	clusters := make([]NutanixCluster, 0, len(body.Data))
	for _, cluster := range body.Data {
		if cluster.ExtID != "" && cluster.Name != "" {
			clusters = append(clusters, NutanixCluster{ID: cluster.ExtID, Name: cluster.Name})
		}
	}
	return clusters, nil
}

func mergeHeaders(base, extra map[string]string) map[string]string {
	for name, value := range extra {
		base[name] = value
	}
	return base
}

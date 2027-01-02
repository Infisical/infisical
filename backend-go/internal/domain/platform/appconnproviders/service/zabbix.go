package service

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

type zabbixCredentials struct {
	APIToken    string `json:"apiToken"`
	InstanceURL string `json:"instanceUrl"`
}

type ZabbixHost struct {
	HostID string `json:"hostid"`
	Host   string `json:"host"`
}

// ListZabbixHosts lists hosts by name. A Zabbix failure reads as no hosts.
func (l *Lookups) ListZabbixHosts(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]ZabbixHost, error) {
	var credentials zabbixCredentials
	if _, err := l.connect(ctx, actor, models.AppZabbix, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Result []ZabbixHost `json:"result"`
	}
	err := l.doJSON(ctx, httpCall{
		Method:  http.MethodPost,
		URL:     trimTrailingSlash(credentials.InstanceURL) + "/api_jsonrpc.php",
		Headers: bearer(credentials.APIToken),
		Body: map[string]any{
			"jsonrpc": "2.0",
			"method":  "host.get",
			"params":  map[string]any{"output": []string{"hostid", "host"}, "sortfield": "host", "sortorder": "ASC"},
			"id":      1,
		},
	}, &body)
	if err != nil || body.Result == nil {
		if err != nil {
			l.logger.ErrorContext(ctx, "Failed to establish connection with zabbix", "error", err)
		}
		return []ZabbixHost{}, nil
	}
	return body.Result, nil
}

package clients

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const jsISOFormat = "2006-01-02T15:04:05.000Z"

// Config is the instance settings destinations' events carry.
type Config struct {
	// SiteURL is what Datadog and Splunk events name as their host.
	SiteURL string
	// NodeEnv is Datadog events' env tag.
	NodeEnv string
}

func hostnameOr(siteURL, fallback string, withPort bool) string {
	parsed, err := url.Parse(siteURL)
	if err != nil || parsed.Host == "" {
		return fallback
	}
	if withPort {
		return parsed.Host
	}
	return parsed.Hostname()
}

// Azure is Azure Monitor's Logs Ingestion API, through a data collection rule.
type Azure struct {
	http *HTTP
	// TokenURL builds the OAuth token endpoint for a tenant; tests point it at a local server.
	TokenURL func(tenantID string) string
	Now      func() time.Time
}

func NewAzure(h *HTTP) *Azure {
	return &Azure{http: h, Now: time.Now, TokenURL: func(tenantID string) string {
		return "https://login.microsoftonline.com/" + tenantID + "/oauth2/v2.0/token"
	}}
}

func (*Azure) Option() Option         { return Option{models.ProviderAzure.Name(), models.ProviderAzure} }
func (*Azure) BatchLimit() BatchLimit { return BatchLimit{MaxLogs: 400, MaxBytes: 700 * 1024} }

func azureStreamURL(c *models.AzureCredentials) string {
	return c.DCEURL + "/dataCollectionRules/" + c.DCRID + "/streams/Custom-" + c.CLTName + "_CL?api-version=2023-01-01"
}

func (a *Azure) toEvent(event Event) Event {
	return withField(event, "TimeGenerated", eventTime(event, a.Now()).UTC().Format(jsISOFormat))
}

func (a *Azure) headers(ctx context.Context, c *models.AzureCredentials) (map[string]string, error) {
	form := url.Values{
		"grant_type": {"client_credentials"}, "client_id": {c.ClientID}, "client_secret": {c.ClientSecret},
		"scope": {"https://monitor.azure.com/.default"},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.TokenURL(c.TenantID), strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := a.http.test.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close
	if res.StatusCode != http.StatusOK {
		return nil, errutil.BadRequest("Request failed with status code %d", res.StatusCode)
	}
	var token struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(res.Body).Decode(&token); err != nil {
		return nil, err
	}
	return map[string]string{"Content-Type": "application/json", "Authorization": "Bearer " + token.AccessToken}, nil
}

func (a *Azure) ValidateCredentials(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	c, err := decode[models.AzureCredentials](raw)
	if err != nil {
		return nil, err
	}
	headers, err := a.headers(ctx, c)
	if err != nil {
		return nil, err
	}
	return raw, a.http.TestSend(ctx, a.Option().Name, azureStreamURL(c), mustJSON([]Event{a.toEvent(pingEvent)}), headers)
}

func (a *Azure) SendBatch(ctx context.Context, raw json.RawMessage, events []Event) error {
	if len(events) == 0 {
		return nil
	}
	c, err := decode[models.AzureCredentials](raw)
	if err != nil {
		return err
	}
	headers, err := a.headers(ctx, c)
	if err != nil {
		return err
	}
	shaped := make([]Event, 0, len(events))
	for _, event := range events {
		shaped = append(shaped, a.toEvent(event))
	}
	body, err := json.Marshal(shaped)
	if err != nil {
		return err
	}
	return a.http.PostBatch(ctx, azureStreamURL(c), body, headers)
}

func (*Azure) DestinationHost(raw json.RawMessage) string {
	c, err := decode[models.AzureCredentials](raw)
	if err != nil {
		return ""
	}
	return models.HostOf(c.DCEURL)
}

func (*Azure) Sanitize(raw json.RawMessage) (any, error) {
	c, err := decode[models.AzureCredentials](raw)
	if err != nil {
		return nil, err
	}
	return map[string]any{"tenantId": c.TenantID, "clientId": c.ClientID, "dceUrl": c.DCEURL, "dcrId": c.DCRID, "cltName": c.CLTName}, nil
}

type Cribl struct{ http *HTTP }

func NewCribl(h *HTTP) *Cribl { return &Cribl{http: h} }

func (*Cribl) Option() Option         { return Option{models.ProviderCribl.Name(), models.ProviderCribl} }
func (*Cribl) BatchLimit() BatchLimit { return BatchLimit{MaxLogs: 900, MaxBytes: 4 * 1024 * 1024} }

func bearerHeaders(token, contentType string) map[string]string {
	return map[string]string{"Content-Type": contentType, "Authorization": "Bearer " + token}
}

func (c *Cribl) ValidateCredentials(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	cribl, err := decode[models.CriblCredentials](raw)
	if err != nil {
		return nil, err
	}
	return raw, c.http.TestSend(ctx, c.Option().Name, cribl.URL, mustJSON(pingEvent), bearerHeaders(cribl.Token, "application/json"))
}

func (c *Cribl) SendBatch(ctx context.Context, raw json.RawMessage, events []Event) error {
	if len(events) == 0 {
		return nil
	}
	cribl, err := decode[models.CriblCredentials](raw)
	if err != nil {
		return err
	}
	body, err := ndjson(events)
	if err != nil {
		return err
	}
	return c.http.PostBatch(ctx, cribl.URL, body, bearerHeaders(cribl.Token, "application/x-ndjson"))
}

func (c *Cribl) SendOne(ctx context.Context, raw json.RawMessage, event Event) error {
	cribl, err := decode[models.CriblCredentials](raw)
	if err != nil {
		return err
	}
	body, err := json.Marshal(event)
	if err != nil {
		return err
	}
	return c.http.PostOne(ctx, cribl.URL, body, bearerHeaders(cribl.Token, "application/json"))
}

func (*Cribl) DestinationHost(raw json.RawMessage) string {
	c, err := decode[models.CriblCredentials](raw)
	if err != nil {
		return ""
	}
	return models.HostOf(c.URL)
}

func (*Cribl) Sanitize(raw json.RawMessage) (any, error) {
	c, err := decode[models.CriblCredentials](raw)
	if err != nil {
		return nil, err
	}
	return map[string]any{"url": c.URL}, nil
}

// Custom is a webhook the organization runs.
type Custom struct{ http *HTTP }

func NewCustom(h *HTTP) *Custom { return &Custom{http: h} }

func (*Custom) Option() Option         { return Option{models.ProviderCustom.Name(), models.ProviderCustom} }
func (*Custom) BatchLimit() BatchLimit { return BatchLimit{MaxLogs: 400, MaxBytes: 700 * 1024} }

func customHeaders(c *models.CustomCredentials) map[string]string {
	headers := map[string]string{"Content-Type": "application/json"}
	for _, header := range c.Headers {
		headers[header.Key] = header.Value
	}
	return headers
}

func (c *Custom) ValidateCredentials(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	custom, err := decode[models.CustomCredentials](raw)
	if err != nil {
		return nil, err
	}
	return raw, c.http.TestSend(ctx, "upstream source", custom.URL, mustJSON(pingEvent), customHeaders(custom))
}

// RestoreMaskedValues puts stored header values back: reads show every header value masked, so an
// update sends the mask for each header it keeps. A masked header the stream no longer has a value
// for is dropped.
func (*Custom) RestoreMaskedValues(raw json.RawMessage, readStored func() (json.RawMessage, error)) (json.RawMessage, error) {
	custom, err := decode[models.CustomCredentials](raw)
	if err != nil {
		return nil, err
	}
	masked := false
	for _, header := range custom.Headers {
		masked = masked || header.Value == models.MaskedCredentialValue
	}
	if !masked {
		return raw, nil
	}
	storedRaw, err := readStored()
	if err != nil {
		return nil, err
	}
	stored, err := decode[models.CustomCredentials](storedRaw)
	if err != nil {
		return nil, err
	}
	storedValues := map[string]string{}
	for _, header := range stored.Headers {
		storedValues[header.Key] = header.Value
	}
	kept := make([]models.CustomHeader, 0, len(custom.Headers))
	for _, header := range custom.Headers {
		if header.Value != models.MaskedCredentialValue {
			kept = append(kept, header)
		} else if value, ok := storedValues[header.Key]; ok {
			kept = append(kept, models.CustomHeader{Key: header.Key, Value: value})
		}
	}
	custom.Headers = kept
	return json.Marshal(custom)
}

func (c *Custom) SendBatch(ctx context.Context, raw json.RawMessage, events []Event) error {
	if len(events) == 0 {
		return nil
	}
	custom, err := decode[models.CustomCredentials](raw)
	if err != nil {
		return err
	}
	body, err := json.Marshal(events)
	if err != nil {
		return err
	}
	return c.http.PostBatch(ctx, custom.URL, body, customHeaders(custom))
}

func (c *Custom) SendOne(ctx context.Context, raw json.RawMessage, event Event) error {
	custom, err := decode[models.CustomCredentials](raw)
	if err != nil {
		return err
	}
	body, err := json.Marshal(event)
	if err != nil {
		return err
	}
	return c.http.PostOne(ctx, custom.URL, body, customHeaders(custom))
}

func (*Custom) DestinationHost(raw json.RawMessage) string {
	c, err := decode[models.CustomCredentials](raw)
	if err != nil {
		return ""
	}
	return models.HostOf(c.URL)
}

func (*Custom) Sanitize(raw json.RawMessage) (any, error) {
	c, err := decode[models.CustomCredentials](raw)
	if err != nil {
		return nil, err
	}
	headers := make([]models.CustomHeader, 0, len(c.Headers))
	for _, header := range c.Headers {
		headers = append(headers, models.CustomHeader{Key: header.Key, Value: models.MaskedCredentialValue})
	}
	return map[string]any{"url": c.URL, "headers": headers}, nil
}

type Datadog struct {
	http   *HTTP
	config Config
}

func NewDatadog(h *HTTP, config Config) *Datadog { return &Datadog{http: h, config: config} }

func (*Datadog) Option() Option         { return Option{models.ProviderDatadog.Name(), models.ProviderDatadog} }
func (*Datadog) BatchLimit() BatchLimit { return BatchLimit{MaxLogs: 900, MaxBytes: 4 * 1024 * 1024} }

func (d *Datadog) toEvent(event Event) Event {
	env := d.config.NodeEnv
	if env == "" {
		env = "unknown"
	}
	out := withField(event, "hostname", hostnameOr(d.config.SiteURL, "infisical", false))
	out["ddsource"], out["service"], out["ddtags"] = "infisical", "infisical", "env:"+env
	return out
}

func datadogHeaders(c *models.DatadogCredentials) map[string]string {
	return map[string]string{"Content-Type": "application/json", "DD-API-KEY": c.Token}
}

func (d *Datadog) ValidateCredentials(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	c, err := decode[models.DatadogCredentials](raw)
	if err != nil {
		return nil, err
	}
	return raw, d.http.TestSend(ctx, d.Option().Name, c.URL, mustJSON(d.toEvent(pingEvent)), datadogHeaders(c))
}

func (d *Datadog) SendBatch(ctx context.Context, raw json.RawMessage, events []Event) error {
	if len(events) == 0 {
		return nil
	}
	c, err := decode[models.DatadogCredentials](raw)
	if err != nil {
		return err
	}
	shaped := make([]Event, 0, len(events))
	for _, event := range events {
		shaped = append(shaped, d.toEvent(event))
	}
	body, err := json.Marshal(shaped)
	if err != nil {
		return err
	}
	return d.http.PostBatch(ctx, c.URL, body, datadogHeaders(c))
}

func (*Datadog) DestinationHost(raw json.RawMessage) string {
	c, err := decode[models.DatadogCredentials](raw)
	if err != nil {
		return ""
	}
	return models.HostOf(c.URL)
}

func (*Datadog) Sanitize(raw json.RawMessage) (any, error) {
	c, err := decode[models.DatadogCredentials](raw)
	if err != nil {
		return nil, err
	}
	return map[string]any{"url": c.URL}, nil
}

// Splunk is Splunk's HTTP Event Collector.
type Splunk struct {
	http   *HTTP
	config Config
	Now    func() time.Time
	// CollectorURL is where a stream's events go; tests point it at a local server.
	CollectorURL func(c *models.SplunkCredentials) string
}

func NewSplunk(h *HTTP, config Config) *Splunk {
	return &Splunk{http: h, config: config, Now: time.Now, CollectorURL: (*models.SplunkCredentials).CollectorURL}
}

func (*Splunk) Option() Option         { return Option{models.ProviderSplunk.Name(), models.ProviderSplunk} }
func (*Splunk) BatchLimit() BatchLimit { return BatchLimit{MaxLogs: 400, MaxBytes: 700 * 1024} }

func (s *Splunk) toHECEvent(event Event) Event {
	hec := Event{
		"time":   float64(eventTime(event, s.Now()).UnixMilli()) / 1000,
		"source": "infisical", "sourcetype": "_json", "event": event,
	}
	if s.config.SiteURL != "" {
		hec["host"] = hostnameOr(s.config.SiteURL, "", true)
	}
	return hec
}

func splunkHeaders(c *models.SplunkCredentials) map[string]string {
	return map[string]string{"Content-Type": "application/json", "Authorization": "Splunk " + c.Token}
}

func (s *Splunk) ValidateCredentials(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	c, err := decode[models.SplunkCredentials](raw)
	if err != nil {
		return nil, err
	}
	return raw, s.http.TestSend(ctx, s.Option().Name, s.CollectorURL(c), mustJSON(s.toHECEvent(pingEvent)), splunkHeaders(c))
}

// RestoreMaskedValues keeps the stream's port when an update leaves it out, rather than falling
// back to the default HEC port.
func (*Splunk) RestoreMaskedValues(raw json.RawMessage, readStored func() (json.RawMessage, error)) (json.RawMessage, error) {
	c, err := decode[models.SplunkCredentials](raw)
	if err != nil {
		return nil, err
	}
	if c.Port != nil {
		return raw, nil
	}
	storedRaw, err := readStored()
	if err != nil {
		return nil, err
	}
	stored, err := decode[models.SplunkCredentials](storedRaw)
	if err != nil {
		return nil, err
	}
	c.Port = stored.Port
	return json.Marshal(c)
}

// SendBatch sends the events as concatenated JSON objects, which is how HEC takes several events.
func (s *Splunk) SendBatch(ctx context.Context, raw json.RawMessage, events []Event) error {
	if len(events) == 0 {
		return nil
	}
	c, err := decode[models.SplunkCredentials](raw)
	if err != nil {
		return err
	}
	var body []byte
	for _, event := range events {
		encoded, err := json.Marshal(s.toHECEvent(event))
		if err != nil {
			return err
		}
		body = append(body, encoded...)
	}
	return s.http.PostBatch(ctx, s.CollectorURL(c), body, splunkHeaders(c))
}

func (*Splunk) DestinationHost(raw json.RawMessage) string {
	c, err := decode[models.SplunkCredentials](raw)
	if err != nil {
		return ""
	}
	return c.Hostname
}

func (*Splunk) Sanitize(raw json.RawMessage) (any, error) {
	c, err := decode[models.SplunkCredentials](raw)
	if err != nil {
		return nil, err
	}
	sanitized := map[string]any{"hostname": c.Hostname}
	if c.Port != nil {
		sanitized["port"] = *c.Port
	}
	return sanitized, nil
}

type SumoLogic struct{ http *HTTP }

func NewSumoLogic(h *HTTP) *SumoLogic { return &SumoLogic{http: h} }

func (*SumoLogic) Option() Option {
	return Option{models.ProviderSumoLogic.Name(), models.ProviderSumoLogic}
}
func (*SumoLogic) BatchLimit() BatchLimit { return BatchLimit{MaxLogs: 900, MaxBytes: 700 * 1024} }

func sumoHeaders(c *models.SumoLogicCredentials, contentType string) map[string]string {
	return map[string]string{"Content-Type": contentType, "x-sumo-token": c.Token}
}

func (s *SumoLogic) ValidateCredentials(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	c, err := decode[models.SumoLogicCredentials](raw)
	if err != nil {
		return nil, err
	}
	return raw, s.http.TestSend(ctx, s.Option().Name, c.URL, mustJSON(pingEvent), sumoHeaders(c, "application/json"))
}

// RestoreMaskedValues keeps the stored token when an update sends the mask back.
func (*SumoLogic) RestoreMaskedValues(raw json.RawMessage, readStored func() (json.RawMessage, error)) (json.RawMessage, error) {
	c, err := decode[models.SumoLogicCredentials](raw)
	if err != nil {
		return nil, err
	}
	if c.Token != models.MaskedCredentialValue {
		return raw, nil
	}
	storedRaw, err := readStored()
	if err != nil {
		return nil, err
	}
	stored, err := decode[models.SumoLogicCredentials](storedRaw)
	if err != nil {
		return nil, err
	}
	c.Token = stored.Token
	return json.Marshal(c)
}

func (s *SumoLogic) SendBatch(ctx context.Context, raw json.RawMessage, events []Event) error {
	if len(events) == 0 {
		return nil
	}
	c, err := decode[models.SumoLogicCredentials](raw)
	if err != nil {
		return err
	}
	body, err := ndjson(events)
	if err != nil {
		return err
	}
	return s.http.PostBatch(ctx, c.URL, body, sumoHeaders(c, "application/x-ndjson"))
}

func (*SumoLogic) DestinationHost(raw json.RawMessage) string {
	c, err := decode[models.SumoLogicCredentials](raw)
	if err != nil {
		return ""
	}
	return models.HostOf(c.URL)
}

func (*SumoLogic) Sanitize(raw json.RawMessage) (any, error) {
	c, err := decode[models.SumoLogicCredentials](raw)
	if err != nil {
		return nil, err
	}
	return map[string]any{"url": c.URL, "token": models.MaskedCredentialValue}, nil
}

package service

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/egress"
)

// WebhookDelivery is one CloudEvents-style webhook request.
type WebhookDelivery struct {
	URL           string
	SigningSecret *string
	Payload       WebhookPayload
}

type WebhookPayload struct {
	SpecVersion     string      `json:"specversion"`
	Type            string      `json:"type"`
	Source          string      `json:"source"`
	ID              string      `json:"id"`
	Time            string      `json:"time"`
	DataContentType string      `json:"datacontenttype"`
	Subject         string      `json:"subject"`
	Data            WebhookData `json:"data"`
}

type WebhookData struct {
	Alert        WebhookAlert         `json:"alert"`
	Certificates []WebhookCertificate `json:"certificates"`
	Metadata     WebhookMetadata      `json:"metadata"`
}

type WebhookAlert struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	AlertBefore   string `json:"alertBefore,omitempty"`
	ApplicationID string `json:"applicationId,omitempty"`
}

type WebhookCertificate struct {
	ID              string   `json:"id"`
	SerialNumber    string   `json:"serialNumber"`
	CommonName      string   `json:"commonName"`
	SAN             []string `json:"san"`
	ProfileName     *string  `json:"profileName"`
	NotBefore       string   `json:"notBefore"`
	NotAfter        string   `json:"notAfter"`
	Status          string   `json:"status"`
	DaysUntilExpiry int      `json:"daysUntilExpiry"`
}

type WebhookMetadata struct {
	TotalCertificates int    `json:"totalCertificates"`
	ViewURL           string `json:"viewUrl"`
}

const isoMillis = "2006-01-02T15:04:05.000Z"

func testDelivery(in TestWebhookInput, orgID uuid.UUID, appName *string) WebhookDelivery {
	now := time.Now().UTC()
	alertID := uuid.Nil.String()
	source := "/alerts/" + alertID
	alert := WebhookAlert{ID: alertID, Name: "Test Alert", AlertBefore: "30d"}
	view := fmt.Sprintf("/organizations/%s/projects/cert-manager/%s/inventory", orgID, in.ProjectID)
	if in.ApplicationID != nil {
		alert.ApplicationID = in.ApplicationID.String()
		source = fmt.Sprintf("/applications/%s/alerts/%s", in.ApplicationID, alertID)
		if appName != nil {
			view = fmt.Sprintf("/organizations/%s/projects/cert-manager/%s/applications/%s", orgID, in.ProjectID, *appName)
		}
	}
	profile := "Test Profile"
	notAfter := now.Add(30 * 24 * time.Hour)
	return WebhookDelivery{
		URL:           in.URL,
		SigningSecret: in.SigningSecret,
		Payload: WebhookPayload{
			SpecVersion: "1.0", Type: "com.infisical.pki.certificate.test", Source: source, ID: uuid.NewString(),
			Time: now.Format(isoMillis), DataContentType: "application/json", Subject: "certificate-test",
			Data: WebhookData{
				Alert: alert,
				Certificates: []WebhookCertificate{{
					ID: uuid.Nil.String(), SerialNumber: "TEST-SERIAL-NUMBER", CommonName: "test.example.com",
					SAN: []string{"test.example.com", "www.test.example.com"}, ProfileName: &profile,
					NotBefore: now.Format(isoMillis), NotAfter: notAfter.Format(isoMillis), Status: "active",
					DaysUntilExpiry: int(math.Ceil(notAfter.Sub(now).Hours() / 24)),
				}},
				Metadata: WebhookMetadata{TotalCertificates: 1, ViewURL: view},
			},
		},
	}
}

// DeliveryError is a webhook the destination refused or never answered.
type DeliveryError struct {
	Message   string
	retryable bool
}

func (e *DeliveryError) Error() string { return e.Message }

// HTTPWebhooks posts webhook deliveries, retrying server errors and network failures.
type HTTPWebhooks struct {
	Client     *http.Client
	SiteURL    string
	MaxRetries int
	RetryDelay time.Duration
}

func (h HTTPWebhooks) Send(ctx context.Context, d WebhookDelivery) error {
	d.Payload.Data.Metadata.ViewURL = h.SiteURL + d.Payload.Data.Metadata.ViewURL
	body, err := json.Marshal(d.Payload)
	if err != nil {
		return fmt.Errorf("encode webhook payload: %w", err)
	}
	var last error
	for attempt := 1; attempt <= max(h.MaxRetries, 1); attempt++ {
		last = h.post(ctx, d, body)
		var failed *DeliveryError
		if last == nil || !errors.As(last, &failed) || !failed.retryable || attempt == h.MaxRetries {
			return last
		}
		select {
		case <-ctx.Done():
			return last
		case <-time.After(h.RetryDelay):
		}
	}
	return last
}

func (h HTTPWebhooks) post(ctx context.Context, d WebhookDelivery, body []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.URL, bytes.NewReader(body))
	if err != nil {
		return &DeliveryError{Message: "Invalid URL"}
	}
	req.Header.Set("Content-Type", "application/json")
	if d.SigningSecret != nil && *d.SigningSecret != "" {
		ts := time.Now().UnixMilli()
		mac := hmac.New(sha256.New, []byte(*d.SigningSecret))
		fmt.Fprintf(mac, "%d.%s", ts, body)
		req.Header.Set("x-infisical-signature", fmt.Sprintf("t=%d,v1=%s", ts, hex.EncodeToString(mac.Sum(nil))))
	}
	res, err := h.Client.Do(req)
	if err != nil {
		if errors.Is(err, egress.ErrBlocked) {
			return &DeliveryError{Message: "Local IPs not allowed as URL"}
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return &DeliveryError{Message: fmt.Sprintf("timeout of %dms exceeded", h.Client.Timeout.Milliseconds()), retryable: true}
		}
		return &DeliveryError{Message: err.Error(), retryable: true}
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, res.Body)
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return &DeliveryError{Message: fmt.Sprintf("Request failed with status code %d", res.StatusCode), retryable: res.StatusCode >= 500}
	}
	return nil
}


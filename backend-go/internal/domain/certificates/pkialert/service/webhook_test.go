package service_test

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/certificates/pkialert/service"
)

func delivery(url string, secret *string) service.WebhookDelivery {
	return service.WebhookDelivery{URL: url, SigningSecret: secret, Payload: service.WebhookPayload{Type: "com.infisical.pki.certificate.test"}}
}

func TestHTTPWebhooks_SignsBody(t *testing.T) {
	secret := "s3cret"
	var header, body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header = r.Header.Get("x-infisical-signature")
		b, _ := io.ReadAll(r.Body)
		body = string(b)
	}))
	defer srv.Close()
	h := service.HTTPWebhooks{Client: &http.Client{Timeout: time.Second}, MaxRetries: 3}
	if err := h.Send(t.Context(), delivery(srv.URL, &secret)); err != nil {
		t.Fatal(err)
	}
	parts := strings.SplitN(header, ",", 2)
	if len(parts) != 2 || !strings.HasPrefix(parts[0], "t=") || !strings.HasPrefix(parts[1], "v1=") {
		t.Fatalf("header=%q", header)
	}
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%s.%s", strings.TrimPrefix(parts[0], "t="), body)
	if strings.TrimPrefix(parts[1], "v1=") != hex.EncodeToString(mac.Sum(nil)) {
		t.Fatalf("signature mismatch: %q", header)
	}
}

func TestHTTPWebhooks_Retries(t *testing.T) {
	for _, tc := range []struct {
		code     int
		attempts int32
	}{{http.StatusInternalServerError, 3}, {http.StatusNotFound, 1}} {
		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			w.WriteHeader(tc.code)
		}))
		h := service.HTTPWebhooks{Client: &http.Client{Timeout: time.Second}, MaxRetries: 3}
		err := h.Send(t.Context(), delivery(srv.URL, nil))
		srv.Close()
		var failed *service.DeliveryError
		if !errors.As(err, &failed) || failed.Message != fmt.Sprintf("Request failed with status code %d", tc.code) {
			t.Fatalf("code %d: err=%v", tc.code, err)
		}
		if calls.Load() != tc.attempts {
			t.Fatalf("code %d: attempts=%d", tc.code, calls.Load())
		}
	}
}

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
	"net/http"
	"strconv"
	"time"

	"github.com/infisical/api/internal/platform/egress"
)

// DeliveryTimeout bounds one webhook request.
const DeliveryTimeout = 30 * time.Second

// HTTPSender posts deliveries with a client built from the webhook egress policy.
type HTTPSender struct{ Client *http.Client }

// Post sends body as JSON and fails on a non-2xx answer, with the messages axios produces, which
// the API stores as the webhook's last error.
func (h HTTPSender) Post(ctx context.Context, url string, body []byte, headers map[string]string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("Invalid URL")
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := h.Client.Do(req)
	switch {
	case errors.Is(err, egress.ErrBlocked):
		return errors.New("Local IPs not allowed as URL")
	case errors.Is(err, context.DeadlineExceeded):
		return fmt.Errorf("timeout of %dms exceeded", DeliveryTimeout.Milliseconds())
	case err != nil:
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("Request failed with status code %d", resp.StatusCode)
	}
	return nil
}

// signedPayload appends the delivery timestamp to body, which must encode as a JSON object, keeping
// its key order, and signs the result with secretKey when one is set.
func signedPayload(body any, secretKey string, now time.Time) ([]byte, map[string]string, error) {
	encoded, err := json.Marshal(body)
	if err != nil {
		return nil, nil, fmt.Errorf("encoding webhook payload: %w", err)
	}
	ts := strconv.FormatInt(now.UnixMilli(), 10)
	encoded = append(encoded[:len(encoded)-1], []byte(`,"timestamp":`+ts+`}`)...)
	headers := map[string]string{}
	if secretKey != "" {
		mac := hmac.New(sha256.New, []byte(secretKey))
		mac.Write(encoded)
		headers["x-infisical-signature"] = "t=" + ts + ";" + hex.EncodeToString(mac.Sum(nil))
	}
	return encoded, headers, nil
}

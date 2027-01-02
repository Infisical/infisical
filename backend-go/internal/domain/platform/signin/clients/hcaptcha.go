// Package clients holds the third-party calls sign-in makes.
package clients

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

const hcaptchaVerifyURL = "https://api.hcaptcha.com/siteverify"

type HCaptcha struct {
	client *http.Client
	secret string
}

func NewHCaptcha(client *http.Client, secret string) *HCaptcha {
	return &HCaptcha{client: client, secret: secret}
}

func (c *HCaptcha) Verify(ctx context.Context, token string) (bool, error) {
	form := url.Values{"response": {token}, "secret": {c.secret}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, hcaptchaVerifyURL, strings.NewReader(form.Encode()))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := c.client.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close of a read body
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return false, fmt.Errorf("hcaptcha siteverify answered %d", res.StatusCode)
	}
	var body struct {
		Success bool `json:"success"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		return false, err
	}
	return body.Success, nil
}

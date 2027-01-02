// Package pylon files user wishes with the Pylon support desk.
// Spec: backend/src/domains/platform/user-accounts/ce/clients/pylon/client.ts.
package pylon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/useraccount/service"
)

const issuesURL = "https://api.usepylon.com/issues"

type Client struct {
	apiKey string
	http   *http.Client
}

func New(apiKey string, httpClient *http.Client) *Client {
	return &Client{apiKey: apiKey, http: httpClient}
}

func (c *Client) IsConfigured() bool { return c.apiKey != "" }

type issue struct {
	Title          string   `json:"title"`
	BodyHTML       string   `json:"body_html"`
	RequesterEmail string   `json:"requester_email,omitempty"`
	RequesterName  string   `json:"requester_name"`
	Tags           []string `json:"tags"`
}

func (c *Client) FileWish(ctx context.Context, wish service.Wish) error {
	body, err := json.Marshal(issue{
		Title: wish.Title, BodyHTML: wish.BodyHTML, RequesterEmail: wish.RequesterEmail,
		RequesterName: wish.RequesterName, Tags: []string{"wish"},
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, issuesURL, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	res, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("pylon: file wish: %w", err)
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, res.Body)
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("pylon: file wish: status %d", res.StatusCode)
	}
	return nil
}

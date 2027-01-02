// Package github asks the GitHub API what the sync needs to know.
// Spec: backend/src/domains/platform/user-federation/ee/clients/github/client.ts.
package github

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const organizationCheckTimeout = 5 * time.Second

type Client struct {
	http    *http.Client
	baseURL string
}

// New takes an egress policy client. baseURL is https://api.github.com outside tests.
func New(httpClient *http.Client, baseURL string) *Client {
	return &Client{http: httpClient, baseURL: strings.TrimRight(baseURL, "/")}
}

// AssertOrganizationReadable refuses unless GitHub shows the organization to the token, or to
// anyone when accessToken is empty.
func (c *Client) AssertOrganizationReadable(ctx context.Context, accessToken, organizationName string) error {
	ctx, cancel := context.WithTimeout(ctx, organizationCheckTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/orgs/"+url.PathEscape(organizationName), http.NoBody)
	if err != nil {
		return failed(organizationName, err)
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	if accessToken != "" {
		req.Header.Set("Authorization", "token "+accessToken)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return failed(organizationName, err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return failed(organizationName, fmt.Errorf("GitHub answered %d", res.StatusCode))
	}
	var org struct {
		Login string `json:"login"`
	}
	if err := json.NewDecoder(res.Body).Decode(&org); err != nil {
		return failed(organizationName, err)
	}
	if !strings.EqualFold(org.Login, organizationName) {
		return errutil.BadRequest("Invalid GitHub organisation") //nolint:misspell // the message clients already see
	}
	return nil
}

// failed is what an unanswered or refused lookup becomes: the TypeScript backend lets Octokit's
// error through as an unhandled one.
func failed(organizationName string, err error) error {
	return errutil.InternalServer("Failed to read GitHub organization").WithErrf("github.AssertOrganizationReadable(org=%s): %w", organizationName, err)
}

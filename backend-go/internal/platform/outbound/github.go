package outbound

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
)

const githubAPIURL = "https://api.github.com"

// maxGitHubResponseBytes is the 10 MB cap the TypeScript request client puts on every response.
const maxGitHubResponseBytes = 10 << 20

// GitHubEmail is one entry of GET /user/emails.
type GitHubEmail struct {
	Email      string  `json:"email"`
	Primary    bool    `json:"primary"`
	Verified   bool    `json:"verified"`
	Visibility *string `json:"visibility"`
}

// GitHubUser is the part of GET /user the login flow reads.
type GitHubUser struct {
	ID    int64  `json:"id"`
	Name  string `json:"name"`
	Login string `json:"login"`
}

// GitHubLoginEmail is the email a GitHub user logs in with. VerifiedByProvider is true only when
// GitHub reports it verified; otherwise Infisical must verify it itself.
type GitHubLoginEmail struct {
	Email              string
	VerifiedByProvider bool
}

// SelectGitHubLoginEmail picks the primary verified email, then any verified email, then the
// primary one. ok is false when the account exposes no usable email.
func SelectGitHubLoginEmail(emails []GitHubEmail) (chosen GitHubLoginEmail, ok bool) {
	preferences := []func(GitHubEmail) bool{
		func(e GitHubEmail) bool { return e.Primary && e.Verified },
		func(e GitHubEmail) bool { return e.Verified },
		func(e GitHubEmail) bool { return e.Primary },
	}
	for _, preferred := range preferences {
		for _, email := range emails {
			if !preferred(email) {
				continue
			}
			if email.Email == "" {
				return GitHubLoginEmail{}, false
			}
			return GitHubLoginEmail{Email: email.Email, VerifiedByProvider: email.Verified}, true
		}
	}
	return GitHubLoginEmail{}, false
}

// GitHub calls the GitHub REST API on behalf of a user's OAuth access token.
type GitHub struct {
	client  *http.Client
	baseURL string
}

// NewGitHub returns a client for api.github.com. client should not follow redirects.
func NewGitHub(client *http.Client) *GitHub {
	return &GitHub{client: client, baseURL: githubAPIURL}
}

// WithBaseURL points the client at another host, for tests.
func (g *GitHub) WithBaseURL(baseURL string) *GitHub {
	return &GitHub{client: g.client, baseURL: baseURL}
}

// Emails lists the user's email addresses.
func (g *GitHub) Emails(ctx context.Context, accessToken string) ([]GitHubEmail, error) {
	var emails []GitHubEmail
	if err := g.get(ctx, accessToken, "/user/emails", &emails); err != nil {
		return nil, err
	}
	return emails, nil
}

// User returns the authenticated user.
func (g *GitHub) User(ctx context.Context, accessToken string) (*GitHubUser, error) {
	var user GitHubUser
	if err := g.get(ctx, accessToken, "/user", &user); err != nil {
		return nil, err
	}
	return &user, nil
}

func (g *GitHub) get(ctx context.Context, accessToken, path string, into any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.baseURL+path, nil)
	if err != nil {
		return fmt.Errorf("github: build request %s: %w", path, err)
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)

	res, err := g.client.Do(req)
	if err != nil {
		return fmt.Errorf("github: GET %s: %w", path, err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("github: GET %s: status %d", path, res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxGitHubResponseBytes+1))
	if err != nil {
		return fmt.Errorf("github: read %s: %w", path, err)
	}
	if len(body) > maxGitHubResponseBytes {
		return fmt.Errorf("github: GET %s: Response exceeded the 10 MB size limit", path)
	}
	if err := json.Unmarshal(body, into); err != nil {
		return fmt.Errorf("github: decode %s: %w", path, err)
	}
	return nil
}

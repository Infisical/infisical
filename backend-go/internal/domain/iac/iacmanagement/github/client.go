// Package github is the GitHub REST client IaC runs use for a connected repository: branch and pull request heads,
// changed files, source archives, commit statuses and plan comments. Spec:
// backend/src/ee/services/iac-management/iac-github-client.ts.
package github

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	requestTimeout = 30 * time.Second
	apiURL         = "https://api.github.com"
	filesPerPage   = 100
	maxFilePages   = 30
)

// TokenIssuer issues an installation token scoped to one repository of the connection's installation.
type TokenIssuer interface {
	RepositoryToken(ctx context.Context, repository string) (string, error)
}

// CommitState is a GitHub commit status state.
type CommitState string

const (
	CommitStatePending CommitState = "pending"
	CommitStateSuccess CommitState = "success"
	CommitStateFailure CommitState = "failure"
	CommitStateError   CommitState = "error"
)

// CommitStatus is one status on a commit.
type CommitStatus struct {
	State       CommitState
	Description string
	TargetURL   string
	Context     string
}

// BranchHead is a branch's current commit.
type BranchHead struct {
	CommitSha string
	Message   string
}

// Client talks to GitHub for one app connection. It issues each repository's token once.
type Client struct {
	http    *http.Client
	baseURL string
	issuer  TokenIssuer

	mu     sync.Mutex
	tokens map[string]string
}

// New builds a client. httpClient must not follow redirects: the archive URL is read from a redirect.
func New(httpClient *http.Client, issuer TokenIssuer) *Client {
	return &Client{http: httpClient, baseURL: apiURL, issuer: issuer, tokens: map[string]string{}}
}

// WithBaseURL points the client at another API root, for tests.
func (c *Client) WithBaseURL(base string) *Client {
	c.baseURL = base
	return c
}

func (c *Client) tokenFor(ctx context.Context, repository string) (string, error) {
	key := strings.ToLower(repository)
	c.mu.Lock()
	token, ok := c.tokens[key]
	c.mu.Unlock()
	if ok {
		return token, nil
	}
	token, err := c.issuer.RepositoryToken(ctx, repository)
	if err != nil {
		var known *errutil.Error
		if errors.As(err, &known) && (known.Status == http.StatusBadRequest || known.Status == http.StatusInternalServerError || known.Status == http.StatusGatewayTimeout) {
			return "", err
		}
		return "", errutil.BadRequest("GitHub would not issue a token for %s. Check that the Infisical IaC GitHub App is still installed and has access to the repository.", repository).WithErr(err)
	}
	c.mu.Lock()
	c.tokens[key] = token
	c.mu.Unlock()
	return token, nil
}

func describeFailure(status int, action string) string {
	switch status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return fmt.Sprintf("GitHub refused to %s (%d). Check that the Infisical IaC GitHub App is installed with access to the repository.", action, status)
	case http.StatusNotFound:
		return fmt.Sprintf("GitHub could not find what was needed to %s. Check the repository and branch, and that the Infisical IaC GitHub App has access to the repository.", action)
	case 0:
		return fmt.Sprintf("Could not %s on GitHub.", action)
	}
	return fmt.Sprintf("Could not %s on GitHub (status %d).", action, status)
}

// request sends one call and decodes a 2xx body into out. expect, when not zero, is the only status accepted.
func (c *Client) request(ctx context.Context, repository, action, method, path string, body, out any, expect int) (*http.Response, error) {
	token, err := c.tokenFor(ctx, repository)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	var reader *bytes.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(encoded)
	}
	var req *http.Request
	if reader != nil {
		req, err = http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
	} else {
		req, err = http.NewRequestWithContext(ctx, method, c.baseURL+path, nil)
	}
	if err != nil {
		return nil, errutil.BadRequest("%s", describeFailure(0, action)).WithErr(err)
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if reader != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, errutil.BadRequest("%s", describeFailure(0, action)).WithErr(err)
	}
	defer res.Body.Close() //nolint:errcheck // the body is read or discarded below
	ok := res.StatusCode >= 200 && res.StatusCode < 300
	if expect != 0 {
		ok = res.StatusCode == expect
	}
	if !ok {
		return nil, errutil.BadRequest("%s", describeFailure(res.StatusCode, action))
	}
	if out != nil {
		if err := json.NewDecoder(res.Body).Decode(out); err != nil {
			return nil, errutil.BadRequest("%s", describeFailure(res.StatusCode, action)).WithErr(err)
		}
	}
	return res, nil
}

func repoPath(repository string) string { return "/repos/" + repository }

// BranchHead is the commit at the branch's head now.
func (c *Client) BranchHead(ctx context.Context, repository, branch string) (*BranchHead, error) {
	var data struct {
		Commit struct {
			Sha    string `json:"sha"`
			Commit struct {
				Message string `json:"message"`
			} `json:"commit"`
		} `json:"commit"`
	}
	path := repoPath(repository) + "/branches/" + url.PathEscape(branch)
	if _, err := c.request(ctx, repository, "read the branch", http.MethodGet, path, nil, &data, 0); err != nil {
		return nil, err
	}
	return &BranchHead{CommitSha: data.Commit.Sha, Message: data.Commit.Commit.Message}, nil
}

// PullRequestHead is the commit at the pull request's head now.
func (c *Client) PullRequestHead(ctx context.Context, repository string, number int) (string, error) {
	var data struct {
		Head struct {
			Sha string `json:"sha"`
		} `json:"head"`
	}
	path := fmt.Sprintf("%s/pulls/%d", repoPath(repository), number)
	if _, err := c.request(ctx, repository, "read the pull request", http.MethodGet, path, nil, &data, 0); err != nil {
		return "", err
	}
	return data.Head.Sha, nil
}

// PullRequestChangedPaths lists the files a pull request changes, with each renamed file's old path. It returns nil
// when there are more than it reads.
func (c *Client) PullRequestChangedPaths(ctx context.Context, repository string, number int) ([]string, error) {
	paths := []string{}
	for page := 1; page <= maxFilePages; page++ {
		var files []struct {
			Filename         string  `json:"filename"`
			PreviousFilename *string `json:"previous_filename"`
		}
		path := fmt.Sprintf("%s/pulls/%d/files?per_page=%d&page=%d", repoPath(repository), number, filesPerPage, page)
		if _, err := c.request(ctx, repository, "list the pull request's files", http.MethodGet, path, nil, &files, 0); err != nil {
			return nil, err
		}
		for _, file := range files {
			paths = append(paths, file.Filename)
			if file.PreviousFilename != nil && *file.PreviousFilename != "" {
				paths = append(paths, *file.PreviousFilename)
			}
		}
		if len(files) < filesPerPage {
			return paths, nil
		}
	}
	return nil, nil
}

func isGitHubDownloadURL(location string) bool {
	u, err := url.Parse(location)
	if err != nil || location == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return u.Scheme == "https" && (host == "codeload.github.com" || strings.HasSuffix(host, ".githubusercontent.com"))
}

// ArchiveURL is the short-lived download URL of the repository's tarball at the commit.
func (c *Client) ArchiveURL(ctx context.Context, repository, commitSha string) (string, error) {
	path := repoPath(repository) + "/tarball/" + url.PathEscape(commitSha)
	res, err := c.request(ctx, repository, "download the repository", http.MethodGet, path, nil, nil, http.StatusFound)
	if err != nil {
		return "", err
	}
	location := res.Header.Get("Location")
	if !isGitHubDownloadURL(location) {
		return "", errutil.BadRequest("GitHub did not say where to download the repository from.")
	}
	return location, nil
}

func truncate(s string, n int) string {
	units := 0
	for i, r := range s {
		width := 1
		if r >= 0x10000 {
			width = 2
		}
		if units+width > n {
			return s[:i]
		}
		units += width
	}
	return s
}

// SetCommitStatus sets the status of the commit for status.Context.
func (c *Client) SetCommitStatus(ctx context.Context, repository, commitSha string, status CommitStatus) error {
	body := map[string]any{
		"state":       status.State,
		"description": truncate(status.Description, 140),
		"context":     truncate(status.Context, 255),
	}
	if status.TargetURL != "" {
		body["target_url"] = status.TargetURL
	}
	path := repoPath(repository) + "/statuses/" + url.PathEscape(commitSha)
	_, err := c.request(ctx, repository, "set the commit status", http.MethodPost, path, body, nil, 0)
	return err
}

// CommentOnPullRequest adds a comment to the pull request's conversation.
func (c *Client) CommentOnPullRequest(ctx context.Context, repository string, number int, body string) error {
	path := fmt.Sprintf("%s/issues/%d/comments", repoPath(repository), number)
	_, err := c.request(ctx, repository, "comment on the pull request", http.MethodPost, path, map[string]string{"body": body}, nil, 0)
	return err
}

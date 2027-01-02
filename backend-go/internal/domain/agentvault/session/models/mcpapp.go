package models

import (
	"net/url"
	"regexp"
)

// KnownMcpApp is an MCP client Infisical recognizes by its client ID.
type KnownMcpApp string

const (
	KnownMcpAppClaude     KnownMcpApp = "claude"
	KnownMcpAppClaudeCode KnownMcpApp = "claude-code"
	KnownMcpAppChatGpt    KnownMcpApp = "chatgpt"
	KnownMcpAppCodex      KnownMcpApp = "codex"
	KnownMcpAppVsCode     KnownMcpApp = "vscode"
)

// Codex is matched before ChatGPT: its client IDs also fit the ChatGPT pattern.
var knownMcpApps = []struct {
	key     KnownMcpApp
	pattern *regexp.Regexp
}{
	{KnownMcpAppClaude, regexp.MustCompile(`^https://claude\.ai/oauth/mcp-oauth-client-metadata$`)},
	{KnownMcpAppClaudeCode, regexp.MustCompile(`^https://claude\.ai/oauth/claude-code-client-metadata$`)},
	{KnownMcpAppCodex, regexp.MustCompile(`^https://chatgpt\.com/oauth/codex/(?:[A-Za-z0-9_-]+/)?client\.json$`)},
	{KnownMcpAppChatGpt, regexp.MustCompile(`^https://chatgpt\.com/oauth/(?:[A-Za-z0-9_-]+/)?client\.json$`)},
	{KnownMcpAppVsCode, regexp.MustCompile(`^https://(?:insiders\.)?vscode\.dev/oauth/client-metadata\.json$`)},
}

// McpApp is an MCP client as a session shows it.
type McpApp struct {
	ID   string
	Name string
	// Host is the client ID's host, nil for an OAuth application registered in the organization.
	Host *string
	Key  *KnownMcpApp
}

func NewMcpApp(clientID, clientName string) McpApp {
	app := McpApp{ID: clientID, Name: clientName}
	if u, err := url.Parse(clientID); err == nil && u.Scheme == "https" && u.Hostname() != "" {
		host := u.Hostname()
		app.Host = &host
	}
	for _, known := range knownMcpApps {
		if known.pattern.MatchString(clientID) {
			key := known.key
			app.Key = &key
			break
		}
	}
	return app
}

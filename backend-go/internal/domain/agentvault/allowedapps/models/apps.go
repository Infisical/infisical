// Package models holds which apps members may connect to a project through its MCP gateways.
// Spec: backend/src/ee/services/agent-vault-allowed-apps/agent-vault-allowed-apps-fns.ts.
package models

import "regexp"

// KnownApp is an MCP app Infisical recognizes by its client ID.
type KnownApp string

const (
	AppClaude     KnownApp = "claude"
	AppClaudeCode KnownApp = "claude-code"
	AppChatGPT    KnownApp = "chatgpt"
	AppCodex      KnownApp = "codex"
	AppVSCode     KnownApp = "vscode"
)

// KnownApps is every recognized app, in the order admins see them.
var KnownApps = []KnownApp{AppClaude, AppClaudeCode, AppChatGPT, AppCodex, AppVSCode}

func (a KnownApp) Name() string {
	switch a {
	case AppClaude:
		return "Claude"
	case AppClaudeCode:
		return "Claude Code"
	case AppChatGPT:
		return "ChatGPT"
	case AppCodex:
		return "Codex"
	case AppVSCode:
		return "VS Code"
	}
	return string(a)
}

func (a KnownApp) Valid() bool {
	for _, known := range KnownApps {
		if a == known {
			return true
		}
	}
	return false
}

// Codex comes before ChatGPT: its client IDs also fit ChatGPT's pattern.
var clientPatterns = []struct {
	app     KnownApp
	pattern *regexp.Regexp
}{
	{AppClaude, regexp.MustCompile(`^https://claude\.ai/oauth/mcp-oauth-client-metadata$`)},
	{AppClaudeCode, regexp.MustCompile(`^https://claude\.ai/oauth/claude-code-client-metadata$`)},
	{AppCodex, regexp.MustCompile(`^https://chatgpt\.com/oauth/codex/(?:[A-Za-z0-9_-]+/)?client\.json$`)},
	{AppChatGPT, regexp.MustCompile(`^https://chatgpt\.com/oauth/(?:[A-Za-z0-9_-]+/)?client\.json$`)},
	{AppVSCode, regexp.MustCompile(`^https://(?:insiders\.)?vscode\.dev/oauth/client-metadata\.json$`)},
}

// FindKnownApp returns the app a client ID belongs to.
func FindKnownApp(clientID string) (KnownApp, bool) {
	for _, c := range clientPatterns {
		if c.pattern.MatchString(clientID) {
			return c.app, true
		}
	}
	return "", false
}

// Patch changes some switches; a nil AllowOtherApps keeps it.
type Patch struct {
	Apps           map[KnownApp]bool
	AllowOtherApps *bool
}

// Config is a project's saved choice. A key missing from apps follows allowOtherApps. Keys this release does not
// know are kept, so a save here does not drop a switch a newer release wrote.
type Config struct {
	apps           map[string]bool
	allowOtherApps bool
}

// RestoreConfig trusts stored data but keeps only boolean switches: it runs on every sign-in, so a malformed row
// must never fail.
func RestoreConfig(apps map[string]any, allowOtherApps bool) *Config {
	clean := map[string]bool{}
	for key, value := range apps {
		if allowed, ok := value.(bool); ok {
			clean[key] = allowed
		}
	}
	return &Config{apps: clean, allowOtherApps: allowOtherApps}
}

// NewConfig is the first save: it stores every app recognized now, so turning off other apps later never turns off
// an app that was listed when the project saved its choice.
func NewConfig(p Patch) *Config {
	apps := map[string]bool{}
	for _, app := range KnownApps {
		allowed, ok := p.Apps[app]
		apps[string(app)] = !ok || allowed
	}
	return &Config{apps: apps, allowOtherApps: p.AllowOtherApps == nil || *p.AllowOtherApps}
}

// Apply returns the config a later save writes: only what it sends changes.
func (c *Config) Apply(p Patch) *Config {
	apps := make(map[string]bool, len(c.apps)+len(p.Apps))
	for key, allowed := range c.apps {
		apps[key] = allowed
	}
	for app, allowed := range p.Apps {
		apps[string(app)] = allowed
	}
	allowOther := c.allowOtherApps
	if p.AllowOtherApps != nil {
		allowOther = *p.AllowOtherApps
	}
	return &Config{apps: apps, allowOtherApps: allowOther}
}

func (c *Config) Apps() map[string]bool { return c.apps }

func (c *Config) AllowOtherApps() bool { return c.allowOtherApps }

func (c *Config) allowsKnown(app KnownApp) bool {
	if c == nil {
		return true
	}
	if allowed, ok := c.apps[string(app)]; ok {
		return allowed
	}
	return c.allowOtherApps
}

// Allows reports whether a client may connect. No saved config allows every app; an app Infisical does not
// recognize, an organization's own OAuth application included, follows allowOtherApps.
func (c *Config) Allows(clientID string) bool {
	if c == nil {
		return true
	}
	if app, ok := FindKnownApp(clientID); ok {
		return c.allowsKnown(app)
	}
	return c.allowOtherApps
}

// AppSwitch is one recognized app and whether members may connect it.
type AppSwitch struct {
	App     KnownApp
	Allowed bool
}

// Resolved is what admins see: every recognized app and the switch for the rest.
type Resolved struct {
	Apps           []AppSwitch
	AllowOtherApps bool
}

// Resolve works on a nil config, which allows everything.
func (c *Config) Resolve() Resolved {
	out := Resolved{Apps: make([]AppSwitch, len(KnownApps)), AllowOtherApps: c == nil || c.allowOtherApps}
	for i, app := range KnownApps {
		out.Apps[i] = AppSwitch{App: app, Allowed: c.allowsKnown(app)}
	}
	return out
}

// Changes names only the switches a patch flips against before (nil: nothing saved), so re-sending a value that is
// already set audits nothing.
func Changes(before *Config, p Patch) Patch {
	current := before.Resolve()
	var changed Patch
	for app, allowed := range p.Apps {
		for _, s := range current.Apps {
			if s.App == app && s.Allowed != allowed {
				if changed.Apps == nil {
					changed.Apps = map[KnownApp]bool{}
				}
				changed.Apps[app] = allowed
			}
		}
	}
	if p.AllowOtherApps != nil && *p.AllowOtherApps != current.AllowOtherApps {
		value := *p.AllowOtherApps
		changed.AllowOtherApps = &value
	}
	return changed
}

// Empty reports a patch with nothing to change.
func (p Patch) Empty() bool { return len(p.Apps) == 0 && p.AllowOtherApps == nil }

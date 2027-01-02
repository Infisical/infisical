package webui

import (
	"regexp"
	"strings"
)

// IndexOptions are the deployment settings baked into index.html once at boot.
type IndexOptions struct {
	CDNHost string
	IsCloud bool
}

var cdnCSPDirectives = []string{"script-src", "style-src", "font-src", "connect-src", "media-src"}

// cloudCSPExtensions are the GTM/analytics hosts allowed on Infisical Cloud only.
var cloudCSPExtensions = []struct {
	directive string
	domains   []string
}{
	{"script-src", []string{
		"https://www.googletagmanager.com",
		"https://www.google-analytics.com",
		"https://googleads.g.doubleclick.net",
		"https://www.googleadservices.com",
		"https://www.google.com",
		"https://js.hs-scripts.com",
		"https://js.hsforms.net",
		"https://js.hs-banner.com",
		"https://js.hs-analytics.net",
		"https://js.usemessages.com",
	}},
	{"frame-src", []string{
		"https://www.googletagmanager.com",
		"https://bid.g.doubleclick.net",
		"https://td.doubleclick.net",
	}},
	{"connect-src", []string{
		"https://www.googletagmanager.com",
		"https://www.google-analytics.com",
		"https://region1.google-analytics.com",
		"https://analytics.google.com",
		"https://stats.g.doubleclick.net",
		"https://googleads.g.doubleclick.net",
		"https://*.hubspot.com",
		"https://forms.hubspot.com",
		"https://api.hubapi.com",
	}},
	{"img-src", []string{
		"https://www.googletagmanager.com",
		"https://www.google-analytics.com",
		"https://www.google.com",
		"https://googleads.g.doubleclick.net",
		"https://www.googleadservices.com",
		"https://track.hubspot.com",
		"https://forms.hubspot.com",
	}},
}

// PrepareIndex rewrites the built index.html for this deployment: asset URLs and
// CSP sources for the CDN, and the analytics CSP sources on Infisical Cloud.
func PrepareIndex(indexHTML string, opts IndexOptions) string {
	if opts.CDNHost != "" {
		indexHTML = strings.ReplaceAll(indexHTML, `src="/assets/`, `src="`+opts.CDNHost+`/assets/`)
		indexHTML = strings.ReplaceAll(indexHTML, `href="/assets/`, `href="`+opts.CDNHost+`/assets/`)
		for _, directive := range cdnCSPDirectives {
			self := regexp.MustCompile(`(` + directive + `\s+'self')`)
			indexHTML = self.ReplaceAllString(indexHTML, "${1} "+escapeReplacement(opts.CDNHost))
		}
	}
	if opts.IsCloud {
		for _, ext := range cloudCSPExtensions {
			indexHTML = appendCSPSources(indexHTML, ext.directive, ext.domains, -1)
		}
	}
	return indexHTML
}

// WithAllowedStorageHostnames lets browsers download session recordings straight
// from the storage hosts a server admin allowed. Only the first connect-src
// directive is extended, as in serve-ui.ts.
func WithAllowedStorageHostnames(indexHTML string, hostnames []string) string {
	if len(hostnames) == 0 {
		return indexHTML
	}
	hosts := make([]string, len(hostnames))
	for i, hostname := range hostnames {
		hosts[i] = "https://" + hostname
	}
	return appendCSPSources(indexHTML, "connect-src", hosts, 1)
}

// appendCSPSources adds sources to the end of a CSP directive, in at most limit
// occurrences of it (all of them when limit is negative).
func appendCSPSources(indexHTML, directive string, sources []string, limit int) string {
	re := regexp.MustCompile(`(` + directive + `\s+[^;]+)(;)`)
	replacement := "${1} " + escapeReplacement(strings.Join(sources, " ")) + "${2}"
	return re.ReplaceAllStringFunc(indexHTML, func(match string) string {
		if limit == 0 {
			return match
		}
		limit--
		return re.ReplaceAllString(match, replacement)
	})
}

// escapeReplacement keeps a literal "$" in operator-supplied text from being read as a capture group.
func escapeReplacement(s string) string { return strings.ReplaceAll(s, "$", "$$") }

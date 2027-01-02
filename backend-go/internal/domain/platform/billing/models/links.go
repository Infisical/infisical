package models

import (
	"net/url"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// ReturnURL is where Stripe sends the buyer back to. It always stays on the application's own
// origin, so a checkout cannot redirect anywhere else. A returnPath that is not a path falls back
// to the org's billing page. A missing site URL is the server's problem, not the buyer's.
func ReturnURL(siteURL, orgID, returnPath string) (string, error) {
	failure := errutil.InternalServer("Failed to build a billing return URL")
	if siteURL == "" {
		return "", failure
	}
	path := returnPath
	if !strings.HasPrefix(path, "/") {
		path = "/organizations/" + orgID + "/billing"
	}
	site, err := url.Parse(siteURL)
	if err != nil || site.Scheme == "" || site.Host == "" {
		return "", failure
	}
	reference, err := url.Parse(path)
	if err != nil {
		return "", failure
	}
	resolved := site.ResolveReference(reference)
	if resolved.Scheme != site.Scheme || resolved.Host != site.Host {
		return "", failure
	}
	return resolved.String(), nil
}

// HTTPSLink drops anything but a well-formed https URL: License Server links go to the browser.
func HTTPSLink(value string) (link string, ok bool) {
	if value == "" {
		return "", false
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return "", false
	}
	return value, true
}

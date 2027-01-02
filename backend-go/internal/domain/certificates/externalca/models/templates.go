package models

import (
	"regexp"
	"strings"
)

// Template is a certificate template an AD CS CA offers for enrollment.
type Template struct {
	ID          string
	Name        string
	Description string
}

var (
	templateRealName = regexp.MustCompile(`(?i)sRealName\s*=\s*"([^"]+)"`)
	templateOption   = regexp.MustCompile(`(?i)<option[^>]+value="([^"]*)"[^>]*>([^<]*)</option>`)
)

// FallbackAzureADCSTemplates are offered when the Web Enrollment page cannot be read or lists none.
func FallbackAzureADCSTemplates() []Template {
	return []Template{
		{ID: "User", Name: "User", Description: "User authentication certificate"},
		{ID: "WebServer", Name: "Web Server", Description: "Web server certificate"},
	}
}

// ParseAzureADCSTemplates reads the templates from the Web Enrollment advanced request page
// (/certsrv/certrqxt.asp): its <option> entries, whose value is "E;<template id>;...", followed by the
// names the page's script assigns to sRealName.
func ParseAzureADCSTemplates(page string) []Template {
	var out []Template
	for _, m := range templateOption.FindAllStringSubmatch(page, -1) {
		value, display := strings.TrimSpace(m[1]), strings.TrimSpace(m[2])
		if value == "" || display == "" || value == "0" || strings.Contains(strings.ToLower(display), "select") {
			continue
		}
		id := display
		if parts := strings.Split(value, ";"); len(parts) >= 2 {
			id = parts[1]
		}
		out = append(out, Template{ID: id, Name: display})
	}
	for _, m := range templateRealName.FindAllStringSubmatch(page, -1) {
		out = append(out, Template{ID: m[1], Name: m[1]})
	}
	if len(out) == 0 {
		return FallbackAzureADCSTemplates()
	}
	for i := range out {
		out[i].Description = "Certificate template: " + out[i].Name
	}
	return out
}

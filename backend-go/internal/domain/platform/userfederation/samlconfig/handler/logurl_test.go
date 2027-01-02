package handler

import "testing"

func TestURLForLog(t *testing.T) {
	cases := map[string]string{
		"https://idp.example.com/app/abc123/sso/saml":  "https://idp.example.com/[REDACTED]",
		"https://idp.example.com":                      "https://idp.example.com/",
		"https://idp.example.com/?token=abc&tenant=t1": "https://idp.example.com/?token=[REDACTED]&tenant=[REDACTED]",
		"HTTPS://idp.example.com:8443/sso?x=1":         "https://idp.example.com:8443/[REDACTED]?x=[REDACTED]",
		"/relative/path?code=1":                        "/[REDACTED]?code=[REDACTED]",
		"https://%zz":                                  "[REDACTED]",
	}
	for raw, want := range cases {
		if got := urlForLog(raw); got != want {
			t.Errorf("urlForLog(%q) = %q, want %q", raw, got, want)
		}
	}
}

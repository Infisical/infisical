package auth

import "testing"

func TestPKCEChallenge_MatchesTheRFC7636AppendixBVector(t *testing.T) {
	if got := PKCEChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"); got != "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" {
		t.Fatalf("got %q", got)
	}
}

func TestCanonicalOAuthResourceURL(t *testing.T) {
	for raw, want := range map[string]string{
		"https://mcp.acme.com/mcp":     "https://mcp.acme.com/mcp",
		"https://MCP.Acme.com/mcp":     "https://mcp.acme.com/mcp",
		"https://mcp.acme.com:443/mcp": "https://mcp.acme.com/mcp",
		"https://mcp.acme.com./mcp":    "https://mcp.acme.com/mcp",
		"https://mcp.acme.com/mcp/":    "https://mcp.acme.com/mcp",
		"https://mcp.acme.com/":        "https://mcp.acme.com",
		"https://mcp.acme.com":         "https://mcp.acme.com",
		"https://mcp.acme.com:8443":    "https://mcp.acme.com:8443",
		"https://bücher.example/mcp":   "https://xn--bcher-kva.example/mcp",
		"http://localhost:8080/mcp":    "http://localhost:8080/mcp",
		"http://[::1]:8080/mcp":        "http://[::1]:8080/mcp",
		"  https://mcp.acme.com/mcp  ": "https://mcp.acme.com/mcp",
	} {
		if got, ok := CanonicalOAuthResourceURL(raw); !ok || got != want {
			t.Errorf("CanonicalOAuthResourceURL(%q) = %q, %v; want %q", raw, got, ok, want)
		}
	}
	for _, raw := range []string{
		"http://mcp.acme.com/mcp",
		"https://user:pass@mcp.acme.com/mcp",
		"https://mcp.acme.com/mcp?x=1",
		"https://mcp.acme.com/mcp?",
		"https://mcp.acme.com/mcp#frag",
		"ftp://mcp.acme.com",
		"not a url",
		"",
	} {
		if got, ok := CanonicalOAuthResourceURL(raw); ok {
			t.Errorf("CanonicalOAuthResourceURL(%q) = %q, want a refusal", raw, got)
		}
	}
}

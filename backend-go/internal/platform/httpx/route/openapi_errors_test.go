package route

import "testing"

func TestDocumentsDefaultErrors_SkipsOtherProtocolRoutes(t *testing.T) {
	for path, want := range map[string]bool{
		"/api/v1/scim/Users/{id}":     false,
		"/api/v1/scim/Groups":         false,
		"/api/v1/cert-manager/acme/x": false,
		"/api/v1/oauth/token":         false,
		"/api/v1/oauth/authorize":     true,
		"/api/v1/scim/scim-tokens":    true,
	} {
		if got := documentsDefaultErrors(path); got != want {
			t.Errorf("documentsDefaultErrors(%q) = %v, want %v", path, got, want)
		}
	}
}

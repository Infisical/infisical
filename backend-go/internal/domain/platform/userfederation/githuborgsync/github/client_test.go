package github

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestAssertOrganizationReadable(t *testing.T) {
	var gotAuth string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		switch r.URL.Path {
		case "/orgs/acme":
			_, _ = w.Write([]byte(`{"login":"Acme"}`))
		case "/orgs/renamed":
			_, _ = w.Write([]byte(`{"login":"other"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	client := New(server.Client(), server.URL)

	if err := client.AssertOrganizationReadable(t.Context(), "tok", "acme"); err != nil || gotAuth != "token tok" {
		t.Fatalf("err = %v, auth = %q", err, gotAuth)
	}
	if err := client.AssertOrganizationReadable(t.Context(), "", "acme"); err != nil || gotAuth != "" {
		t.Fatalf("err = %v, auth = %q", err, gotAuth)
	}

	var appErr *errutil.Error
	err := client.AssertOrganizationReadable(t.Context(), "", "renamed")
	if !errors.As(err, &appErr) || appErr.Status != http.StatusBadRequest || appErr.Message != "Invalid GitHub organisation" { //nolint:misspell // the message clients already see
		t.Fatalf("got %v", err)
	}
	err = client.AssertOrganizationReadable(t.Context(), "", "missing")
	if !errors.As(err, &appErr) || appErr.Status != http.StatusInternalServerError {
		t.Fatalf("got %v", err)
	}
}

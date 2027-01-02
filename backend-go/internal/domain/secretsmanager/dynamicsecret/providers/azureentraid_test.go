package providers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func entraTestServer(t *testing.T, passwords *[]string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/oauth2/v2.0/token"):
			_ = r.ParseForm()
			if r.PostForm.Get("client_id") != "app" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"access_token":"tok"}`))
		case r.Method == http.MethodPatch && r.URL.Path == "/graph/users/user-1":
			var body struct {
				PasswordProfile struct{ Password string } `json:"passwordProfile"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			*passwords = append(*passwords, body.PasswordProfile.Password)
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && r.URL.Path == "/graph/users":
			_, _ = w.Write([]byte(`{"value":[{"id":"user-1","displayName":"Ada","userPrincipalName":"ada@example.com"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
}

func TestAzureEntraIDLeaseResetsPassword(t *testing.T) {
	var passwords []string
	server := entraTestServer(t, &passwords)
	defer server.Close()
	provider := AzureEntraID{HTTP: server.Client(), LoginURL: server.URL, GraphURL: server.URL + "/graph"}
	inputs := Inputs{"tenantId": "t", "userId": "user-1", "email": "ada@example.com", "applicationId": "app", "clientSecret": randomString(alphaNumeric, 8)}
	ctx := context.Background()

	if err := provider.ValidateConnection(ctx, inputs, ""); err != nil {
		t.Fatal(err)
	}
	issued, err := provider.Create(ctx, CreateRequest{Inputs: inputs})
	if err != nil {
		t.Fatal(err)
	}
	if issued.EntityID != "user-1" || issued.Data["password"] != passwords[0] || issued.Data["email"] != "ada@example.com" {
		t.Fatalf("got %+v", issued)
	}
	if _, err := provider.Revoke(ctx, RevokeRequest{Inputs: inputs, EntityID: "user-1"}); err != nil {
		t.Fatal(err)
	}
	if len(passwords) != 2 || passwords[0] == passwords[1] {
		t.Fatal("revoke should reset the password again")
	}

	users, err := provider.Users(ctx, "t", "app", "s")
	if err != nil || len(users) != 1 || users[0] != (EntraUser{Name: "Ada", ID: "user-1", Email: "ada@example.com"}) {
		t.Fatalf("got %+v, %v", users, err)
	}

	inputs["applicationId"] = "other"
	err = provider.ValidateConnection(ctx, inputs, "")
	if err == nil || errText(err) != "Failed to connect with provider: Request failed with status code 401" {
		t.Fatalf("got %v", err)
	}
}

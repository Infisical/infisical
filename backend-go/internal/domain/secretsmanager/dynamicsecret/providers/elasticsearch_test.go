package providers

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestElasticSearchLeaseLifecycle(t *testing.T) {
	var mu sync.Mutex
	users := map[string]map[string]any{}
	apiKey := randomString(alphaNumeric, 12)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" || !strings.HasPrefix(r.Header.Get("Authorization"), "ApiKey ") {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"type":"security_exception","reason":"missing authentication credentials"}}`))
			return
		}
		mu.Lock()
		defer mu.Unlock()
		name := strings.TrimPrefix(r.URL.Path, "/_security/user/")
		switch r.Method {
		case http.MethodPut:
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			users[name] = body
		case http.MethodDelete:
			if _, ok := users[name]; !ok {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"found":false}`))
				return
			}
			delete(users, name)
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer server.Close()

	var dialer net.Dialer
	provider := ElasticSearch{Dial: dialer.DialContext}
	host, port, _ := net.SplitHostPort(strings.TrimPrefix(server.URL, "http://"))
	portNum, _ := net.LookupPort("tcp", port)
	inputs := Inputs{
		"host": "http://" + host, "port": float64(portNum), "roles": []any{"superuser"},
		"auth": map[string]any{"type": "api-key", "apiKey": apiKey, "apiKeyId": "key-id"},
	}
	ctx := context.Background()
	if err := provider.ValidateConnection(ctx, inputs, ""); err != nil {
		t.Fatal(err)
	}
	issued, err := provider.Create(ctx, CreateRequest{Inputs: inputs, ExpireAt: time.Now().Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	if u := users[issued.EntityID]; u == nil || u["password"] != issued.Data["DB_PASSWORD"] || u["full_name"] != "Managed by Infisical.com" {
		t.Fatalf("user not created: %+v", users)
	}
	if _, err := provider.Revoke(ctx, RevokeRequest{Inputs: inputs, EntityID: issued.EntityID}); err != nil {
		t.Fatal(err)
	}
	if len(users) != 0 {
		t.Fatal("user should be deleted")
	}
	if _, err := provider.Revoke(ctx, RevokeRequest{Inputs: inputs, EntityID: issued.EntityID}); err == nil ||
		!strings.HasPrefix(errText(err), "Failed to revoke lease from provider: ") || strings.Contains(errText(err), issued.EntityID) {
		t.Fatalf("got %v", err)
	}

	inputs["auth"] = map[string]any{"type": "basic"}
	if _, err := provider.ValidateInputs(ctx, inputs, ValidateMeta{}); err == nil {
		t.Fatal("unknown auth type should be rejected")
	}
}

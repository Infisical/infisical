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

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
)

type fakeCluster struct {
	mu       sync.Mutex
	objects  map[string]bool
	token    string
	requests []string
}

func (c *fakeCluster) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer "+c.token {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"message":"Unauthorized"}`))
		return
	}
	c.requests = append(c.requests, r.Method+" "+r.URL.Path)
	switch {
	case strings.HasSuffix(r.URL.Path, "/token"):
		_, _ = w.Write([]byte(`{"status":{"token":"sa-token"}}`))
	case r.Method == http.MethodPost:
		var body struct {
			Metadata struct{ Name string } `json:"metadata"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		c.objects[r.URL.Path+"/"+body.Metadata.Name] = true
		w.WriteHeader(http.StatusCreated)
	case r.Method == http.MethodDelete:
		if !c.objects[r.URL.Path] {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"message":"not found"}`))
			return
		}
		delete(c.objects, r.URL.Path)
	default:
		_, _ = w.Write([]byte(`{}`))
	}
}

func TestKubernetesDynamicLeaseLifecycle(t *testing.T) {
	cluster := &fakeCluster{objects: map[string]bool{}, token: randomString(alphaNumeric, 12)}
	server := httptest.NewServer(cluster)
	defer server.Close()
	var dialer net.Dialer
	provider := Kubernetes{Dial: dialer.DialContext}
	inputs := Inputs{
		"url": server.URL, "clusterToken": cluster.token, "credentialType": "dynamic", "namespace": "apps, jobs",
		"roleType": "role", "role": "reader", "audiences": []any{},
	}
	ctx := context.Background()
	if _, err := provider.ValidateInputs(ctx, inputs, ValidateMeta{}); err != nil {
		t.Fatal(err)
	}
	if err := provider.ValidateConnection(ctx, inputs, ""); err != nil {
		t.Fatal(err)
	}
	if len(cluster.objects) != 0 {
		t.Fatalf("validation left objects behind: %v", cluster.objects)
	}

	jobs := "jobs"
	issued, err := provider.Create(ctx, CreateRequest{Inputs: inputs, ExpireAt: time.Now().Add(time.Hour), Config: &models.LeaseConfig{Namespace: &jobs}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(issued.EntityID, "dynamic-secret-sa-") || issued.Data["TOKEN"] != "sa-token" || len(cluster.objects) != 2 {
		t.Fatalf("got %+v, objects %v", issued, cluster.objects)
	}
	if _, err := provider.Revoke(ctx, RevokeRequest{Inputs: inputs, EntityID: issued.EntityID, Config: &models.LeaseConfig{Namespace: &jobs}}); err != nil {
		t.Fatal(err)
	}
	if len(cluster.objects) != 0 {
		t.Fatalf("revocation left objects behind: %v", cluster.objects)
	}

	other := "other"
	_, err = provider.Create(ctx, CreateRequest{Inputs: inputs, ExpireAt: time.Now().Add(time.Hour), Config: &models.LeaseConfig{Namespace: &other}})
	if err == nil || errText(err) != "Failed to create lease from provider: Namespace other is not allowed. Allowed namespaces: apps, jobs" {
		t.Fatalf("got %v", err)
	}

	inputs["clusterToken"] = "wrong"
	if err := provider.ValidateConnection(ctx, inputs, ""); err == nil || !strings.HasPrefix(errText(err), "Failed to connect with provider: Unauthorized. You may need to manually clean up") {
		t.Fatalf("got %v", err)
	}
}

func TestKubernetesValidateInputsRules(t *testing.T) {
	cases := map[string]Inputs{
		"When auth method is set to Token, a cluster token must be provided":          {"url": "https://k8s", "credentialType": "static", "serviceAccountName": "sa", "namespace": "ns", "audiences": []any{}},
		"Namespace must be a single value, not a comma-separated list":                {"url": "https://k8s", "clusterToken": "t", "credentialType": "static", "serviceAccountName": "sa", "namespace": "a,b", "audiences": []any{}},
		"Cannot specify both a gateway and a gateway pool":                            {"url": "https://k8s", "clusterToken": "t", "credentialType": "static", "serviceAccountName": "sa", "namespace": "a", "gatewayId": "g", "gatewayPoolId": "p"},
		"Invalid URL. Must start with http:// or https:// (e.g. https://example.com)": {"url": "k8s", "clusterToken": "t", "credentialType": "static", "serviceAccountName": "sa", "namespace": "a"},
	}
	for want, in := range cases {
		_, err := Kubernetes{}.ValidateInputs(context.Background(), in, ValidateMeta{})
		if err == nil || !strings.Contains(errText(err), want) {
			t.Errorf("want %q, got %v", want, err)
		}
	}
}

package route

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	"github.com/go-chi/chi/v5"
)

type certReq struct {
	ID     string `path:"id"`
	Debug  string `query:"debug" hidden:"true"`
	Limit  *int   `query:"limit"`
	Expand string `query:"expand"`
	Body   struct {
		Name     string  `json:"name"`
		Note     *string `json:"note"`
		Internal string  `json:"internal" hidden:"true"`
	}
}

type certItem struct {
	ID        string  `json:"id"`
	ProjectID string  `json:"projectId"`
	RevokedAt *string `json:"revokedAt"`
	Comment   *string `json:"comment,omitempty"`
	Secret    string  `json:"secret" hidden:"true"`
}

type certRes struct {
	ProjectID    string     `json:"projectId"`
	Certificates []certItem `json:"certificates"`
}

type schemaView struct {
	Type                 string                `json:"type"`
	Nullable             bool                  `json:"nullable"`
	Required             []string              `json:"required"`
	Properties           map[string]schemaView `json:"properties"`
	Items                *schemaView           `json:"items"`
	AdditionalProperties any                   `json:"additionalProperties"`
}

type operationView struct {
	Parameters  []struct{ Name string } `json:"parameters"`
	RequestBody struct {
		Content map[string]struct{ Schema schemaView } `json:"content"`
	} `json:"requestBody"`
	Responses map[string]struct {
		Content map[string]struct{ Schema schemaView } `json:"content"`
	} `json:"responses"`
}

func schemaTestDocument(t *testing.T, full bool) map[string]map[string]operationView {
	t.Helper()
	spec := NewSpec()
	spec.Full = full
	r := NewRouter(chi.NewRouter(), &Hooks{}, spec)
	handler := func(context.Context, *certReq) (*certRes, error) { return &certRes{}, nil }
	for _, rt := range []Route[certReq, certRes]{
		{Method: http.MethodPost, Path: "/api/v1/cert-manager/certificates/{id}", OperationID: "certs", Handler: handler},
		{Method: http.MethodPost, Path: "/api/v1/other/{id}", OperationID: "other", Handler: handler},
		{Method: http.MethodPost, Path: "/api/v1/internal/{id}", OperationID: "internal", Hidden: true, Handler: handler},
	} {
		Register(r, rt)
	}
	raw, err := json.Marshal(spec.Document())
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]operationView `json:"paths"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return doc.Paths
}

func paramNames(op *operationView) []string {
	names := make([]string, 0, len(op.Parameters))
	for _, p := range op.Parameters {
		names = append(names, p.Name)
	}
	return names
}

func TestSpec_ResponseFieldsWithoutOmitemptyAreRequiredEvenWhenNullable(t *testing.T) {
	op := schemaTestDocument(t, false)["/api/v1/other/{id}"]["post"]
	item := op.Responses["200"].Content["application/json"].Schema.Properties["certificates"].Items

	if want := []string{"id", "projectId", "revokedAt"}; !slices.Equal(item.Required, want) {
		t.Fatalf("required = %v, want %v", item.Required, want)
	}
	if !item.Properties["revokedAt"].Nullable {
		t.Fatal("revokedAt must be nullable")
	}
	if item.AdditionalProperties != false {
		t.Fatalf("additionalProperties = %v, want false", item.AdditionalProperties)
	}
}

func TestSpec_RequestPointerFieldsAreOptional(t *testing.T) {
	op := schemaTestDocument(t, false)["/api/v1/other/{id}"]["post"]
	body := op.RequestBody.Content["application/json"].Schema

	if want := []string{"name"}; !slices.Equal(body.Required, want) {
		t.Fatalf("required = %v, want %v", body.Required, want)
	}
}

func TestSpec_HiddenFieldsAndRoutesAppearOnlyInTheFullSpec(t *testing.T) {
	published := schemaTestDocument(t, false)
	op := published["/api/v1/other/{id}"]["post"]
	if _, ok := published["/api/v1/internal/{id}"]; ok {
		t.Fatal("hidden route published")
	}
	if names := paramNames(&op); slices.Contains(names, "debug") || !slices.Contains(names, "expand") {
		t.Fatalf("published parameters = %v", names)
	}
	if _, ok := op.RequestBody.Content["application/json"].Schema.Properties["internal"]; ok {
		t.Fatal("hidden body field published")
	}
	if _, ok := op.Responses["200"].Content["application/json"].Schema.Properties["certificates"].Items.Properties["secret"]; ok {
		t.Fatal("hidden response field published")
	}

	full := schemaTestDocument(t, true)
	op = full["/api/v1/other/{id}"]["post"]
	if _, ok := full["/api/v1/internal/{id}"]; !ok {
		t.Fatal("hidden route missing from the full spec")
	}
	if !slices.Contains(paramNames(&op), "debug") {
		t.Fatal("hidden parameter missing from the full spec")
	}
	if _, ok := op.RequestBody.Content["application/json"].Schema.Properties["internal"]; !ok {
		t.Fatal("hidden body field missing from the full spec")
	}
}

func TestSpec_CertManagerResponsesOmitProjectIDUnlessFull(t *testing.T) {
	const certPath, otherPath = "/api/v1/cert-manager/certificates/{id}", "/api/v1/other/{id}"
	responseOf := func(doc map[string]map[string]operationView, path string) schemaView {
		return doc[path]["post"].Responses["200"].Content["application/json"].Schema
	}

	published := schemaTestDocument(t, false)
	res := responseOf(published, certPath)
	item := res.Properties["certificates"].Items
	if _, ok := res.Properties["projectId"]; ok || slices.Contains(res.Required, "projectId") {
		t.Fatalf("top-level projectId published: %+v", res)
	}
	if _, ok := item.Properties["projectId"]; ok || slices.Contains(item.Required, "projectId") {
		t.Fatalf("nested projectId published: %+v", item)
	}
	if _, ok := responseOf(published, otherPath).Properties["projectId"]; !ok {
		t.Fatal("projectId stripped outside cert-manager")
	}
	if _, ok := responseOf(schemaTestDocument(t, true), certPath).Properties["projectId"]; !ok {
		t.Fatal("projectId missing from the full spec")
	}
}

func TestSpec_DocumentHiddenRoutesKeepsHiddenFieldsOut(t *testing.T) {
	spec := NewSpec()
	spec.DocumentHiddenRoutes = true
	r := NewRouter(chi.NewRouter(), &Hooks{}, spec)
	Register(r, Route[certReq, certRes]{
		Method: http.MethodPost, Path: "/api/v1/internal/{id}", OperationID: "internal", Hidden: true,
		Handler: func(context.Context, *certReq) (*certRes, error) { return &certRes{}, nil },
	})
	raw, err := json.Marshal(spec.Document())
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]operationView `json:"paths"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	op, ok := doc.Paths["/api/v1/internal/{id}"]["post"]
	if !ok {
		t.Fatal("hidden route not documented")
	}
	if slices.Contains(paramNames(&op), "debug") {
		t.Fatal("hidden parameter documented")
	}
}

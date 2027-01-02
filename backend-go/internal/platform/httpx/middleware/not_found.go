package middlewares

import (
	"encoding/json"
	"net/http"

	"github.com/infisical/api/internal/platform/requestid"
)

const apiReferenceDocsURL = "https://infisical.com/docs/api-reference"

type routeNotFoundBody struct {
	ReqID            string `json:"reqId"`
	StatusCode       int    `json:"statusCode"`
	Message          string `json:"message"`
	Error            string `json:"error"`
	DocumentationURL string `json:"documentationUrl"`
}

// NotFound answers requests no route matches. Only this response carries
// documentationUrl; a NotFoundError returned by a handler does not.
func NotFound(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusNotFound)
	_ = json.NewEncoder(w).Encode(routeNotFoundBody{
		ReqID:            requestid.FromContext(r.Context()),
		StatusCode:       http.StatusNotFound,
		Message:          "Route " + r.Method + ":" + r.URL.RequestURI() + " not found",
		Error:            "Not Found",
		DocumentationURL: apiReferenceDocsURL,
	})
}

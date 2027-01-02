// Package handler declares the ACME routes. ACME clients only understand RFC 7807 problem
// documents, so request-shape failures and ACME errors are written as application/problem+json here
// rather than through the Infisical error format.
package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
	"github.com/infisical/api/internal/domain/certificates/acme/service"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/requestid"
)

const maxJWSBytes = route.DefaultMaxBodyBytes

var tags = []string{"PKI ACME"}

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler {
	return &Handler{svc: svc}
}

type profileReq struct {
	ProfileID string `path:"profileId"`
}

type applicationProfileReq struct {
	ApplicationID string `path:"applicationId"`
	ProfileID     string `path:"profileId"`
}

type accountReq struct {
	ProfileID string `path:"profileId"`
	AccountID string `path:"accountId"`
}

type orderReq struct {
	ProfileID string `path:"profileId"`
	OrderID   string `path:"orderId"`
}

type authorizationReq struct {
	ProfileID string `path:"profileId"`
	AuthzID   string `path:"authzId"`
}

type challengeReq struct {
	ProfileID   string `path:"profileId"`
	AuthzID     string `path:"authzId"`
	ChallengeID string `path:"challengeId"`
}

type directoryMeta struct {
	ExternalAccountRequired bool `json:"externalAccountRequired"`
}

type directoryRes struct {
	NewNonce   string        `json:"newNonce"`
	NewAccount string        `json:"newAccount"`
	NewOrder   string        `json:"newOrder"`
	Meta       directoryMeta `json:"meta"`
}

type accountBody struct {
	Status  string   `json:"status"`
	Contact []string `json:"contact,omitempty"`
	Orders  string   `json:"orders,omitempty"`
}

type identifierBody struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

type orderBody struct {
	Status         string           `json:"status"`
	Expires        string           `json:"expires,omitempty"`
	NotBefore      string           `json:"notBefore,omitempty"`
	NotAfter       string           `json:"notAfter,omitempty"`
	Identifiers    []identifierBody `json:"identifiers"`
	Authorizations []string         `json:"authorizations"`
	Finalize       string           `json:"finalize"`
	Certificate    string           `json:"certificate,omitempty"`
}

type ordersBody struct {
	Orders []string `json:"orders"`
}

type challengeBody struct {
	Type   string `json:"type"`
	URL    string `json:"url"`
	Status string `json:"status"`
	Token  string `json:"token"`
}

type authorizationBody struct {
	Status     string          `json:"status"`
	Expires    string          `json:"expires,omitempty"`
	Identifier identifierBody  `json:"identifier"`
	Wildcard   bool            `json:"wildcard,omitempty"`
	Challenges []challengeBody `json:"challenges"`
}

// acmeRes is a signed-request response: JSON (or a PEM chain) with the fresh nonce and the
// resource's Location and Link headers. A problem replaces the body when the request failed.
type acmeRes struct {
	reply   service.Reply
	nonce   string
	body    any
	pem     string
	problem *models.Problem
}

func (res *acmeRes) Respond(w http.ResponseWriter, r *http.Request) error {
	if res.problem != nil {
		writeProblem(w, r, res.problem)
		return nil
	}
	h := w.Header()
	if res.reply.Location != "" {
		h.Set("Location", res.reply.Location)
	}
	for _, link := range res.reply.Links {
		h.Add("Link", link)
	}
	h.Set("Replay-Nonce", res.nonce)
	h.Set("Cache-Control", "no-store")
	if res.body == nil {
		h.Set("Content-Type", "application/pem-certificate-chain")
		w.WriteHeader(res.reply.Status)
		_, err := io.WriteString(w, res.pem)
		return err
	}
	h.Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(res.reply.Status)
	return json.NewEncoder(w).Encode(res.body)
}

func writeProblem(w http.ResponseWriter, r *http.Request, p *models.Problem) {
	w.Header().Set("Content-Type", "application/problem+json; charset=utf-8")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"reqId":  requestid.FromContext(r.Context()),
		"error":  p.Name,
		"status": p.Status,
		"type":   p.URN(),
		"detail": p.Detail,
	})
}

// problemRes lets a route that otherwise returns JSON answer with a problem document.
type problemRes struct{ problem *models.Problem }

func (res *problemRes) Respond(w http.ResponseWriter, r *http.Request) error {
	writeProblem(w, r, res.problem)
	return nil
}

// asProblem returns a response for ACME errors and passes every other error to the Infisical writer.
func asProblem(err error) (*models.Problem, error) {
	var p *models.Problem
	if errors.As(err, &p) {
		return p, nil
	}
	return nil, err
}

func invalidRequest(fields ...string) *models.Problem {
	return models.Malformed("Invalid request: %s", strings.Join(fields, "; "))
}

// parseIDs checks the UUID path parameters in declaration order, as the Zod params schema does.
func parseIDs(params ...[2]string) ([]uuid.UUID, *models.Problem) {
	ids := make([]uuid.UUID, 0, len(params))
	var issues []string
	for _, p := range params {
		id, err := uuid.Parse(p[1])
		if err != nil || len(p[1]) != 36 {
			issues = append(issues, p[0]+": Invalid uuid")
			continue
		}
		ids = append(ids, id)
	}
	if len(issues) > 0 {
		return nil, invalidRequest(issues...)
	}
	return ids, nil
}

// readJWS decodes the flattened JWS body the way the router's jose+json parser and RawJwsPayloadSchema do.
func readJWS(ctx context.Context) (service.FlattenedJWS, *models.Problem) {
	r := route.Request(ctx)
	raw, err := io.ReadAll(http.MaxBytesReader(route.ResponseWriter(ctx), r.Body, maxJWSBytes))
	if err != nil {
		return service.FlattenedJWS{}, invalidRequest("body is not valid JSON")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return service.FlattenedJWS{}, invalidRequest("body: Required")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		var anyValue any
		if json.Unmarshal(raw, &anyValue) != nil {
			return service.FlattenedJWS{}, invalidRequest("body is not valid JSON")
		}
		return service.FlattenedJWS{}, invalidRequest("body: Expected object, received " + jsType(anyValue))
	}
	var jws service.FlattenedJWS
	var issues []string
	for _, f := range []struct {
		name string
		dst  *string
	}{{"protected", &jws.Protected}, {"payload", &jws.Payload}, {"signature", &jws.Signature}} {
		value, ok := fields[f.name]
		if !ok {
			issues = append(issues, f.name+": Required")
			continue
		}
		if err := json.Unmarshal(value, f.dst); err != nil || string(value) == "null" {
			var v any
			_ = json.Unmarshal(value, &v)
			issues = append(issues, f.name+": Expected string, received "+jsType(v))
		}
	}
	if len(issues) > 0 {
		return service.FlattenedJWS{}, invalidRequest(issues...)
	}
	return jws, nil
}

func jsType(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	default:
		return "object"
	}
}

// requestURL rebuilds the URL the client signed from the forwarded protocol and host, as Fastify's
// req.protocol and req.host do behind the trusted proxy.
func requestURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if proto := firstHeaderValue(r, "X-Forwarded-Proto"); proto != "" {
		scheme = proto
	}
	host := r.Host
	if forwarded := firstHeaderValue(r, "X-Forwarded-Host"); forwarded != "" {
		host = forwarded
	}
	return scheme + "://" + host + r.URL.RequestURI()
}

func firstHeaderValue(r *http.Request, name string) string {
	value, _, _ := strings.Cut(r.Header.Get(name), ",")
	return strings.TrimSpace(value)
}

// call reads the signed request; a problem means the response is already decided.
func call(ctx context.Context, profileID uuid.UUID, applicationID *uuid.UUID) (service.Call, *models.Problem) {
	jws, problem := readJWS(ctx)
	if problem != nil {
		return service.Call{}, problem
	}
	r := route.Request(ctx)
	client := reqctx.ClientFrom(ctx)
	return service.Call{
		RequestURL: requestURL(r), ProfileID: profileID, ApplicationID: applicationID, JWS: jws,
		Client: service.RequestInfo{IPAddress: client.IP, UserAgent: client.UserAgent},
	}, nil
}

// finish turns a use case's outcome into the response: ACME errors become problem documents,
// and a success gets a fresh nonce.
func (h *Handler) finish(ctx context.Context, profileID uuid.UUID, reply service.Reply, body any, pem string, err error) (*acmeRes, error) {
	if err != nil {
		problem, err := asProblem(err)
		if err != nil {
			return nil, err
		}
		return &acmeRes{problem: problem}, nil
	}
	nonce, err := h.svc.NewNonce(ctx, profileID)
	if err != nil {
		if problem, err := asProblem(err); err == nil {
			return &acmeRes{problem: problem}, nil
		}
		return nil, err
	}
	return &acmeRes{reply: reply, nonce: nonce, body: body, pem: pem}, nil
}

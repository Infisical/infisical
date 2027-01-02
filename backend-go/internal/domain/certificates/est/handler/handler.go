// Package handler serves EST under /.well-known/est. Bodies are PKCS#10 and responses base64 PKCS#7, so the
// routes read and write the raw request instead of JSON.
package handler

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

const csrContentType = "application/pkcs10"

// maxCSRBytes is Fastify's default bodyLimit, which the EST routes keep.
const maxCSRBytes = 1 << 20

type Handler struct {
	svc *service.Service
	// clientCertHeader is SSL_CLIENT_CERTIFICATE_HEADER_KEY, the header a TLS-terminating proxy puts the
	// client certificate in.
	clientCertHeader string
}

func New(svc *service.Service, clientCertHeader string) *Handler {
	return &Handler{svc: svc, clientCertHeader: clientCertHeader}
}

type identifierReq struct {
	Identifier    string `path:"identifier" validate:"min=1"`
	Authorization string `header:"Authorization"`
}

type applicationReq struct {
	ApplicationID string `path:"applicationId"`
	ProfileID     string `path:"profileId"`
	Authorization string `header:"Authorization"`
}

// pkcs7Res is the base64 PKCS#7 certs-only body every EST success returns.
type pkcs7Res struct{ body string }

func (p *pkcs7Res) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "application/pkcs7-mime; smime-type=certs-only")
	w.Header().Set("Content-Transfer-Encoding", "base64")
	w.WriteHeader(http.StatusOK)
	_, err := io.WriteString(w, p.body)
	return err
}

// challengeRes is the 401 Basic challenge. The TS route sends Content-Length: 0, so no body reaches the client.
type challengeRes struct{}

func (challengeRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("WWW-Authenticate", `Basic realm="infisical"`)
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(http.StatusUnauthorized)
	return nil
}

// unsupportedMediaRes mirrors the TS onRequest hook, which answers in plain text.
type unsupportedMediaRes struct{}

func (unsupportedMediaRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusUnsupportedMediaType)
	_, err := io.WriteString(w, "Content-Type must be "+csrContentType)
	return err
}

// estRes is whichever of the above a route answers with.
type estRes struct{ route.Responder }

func (e *estRes) Respond(w http.ResponseWriter, r *http.Request) error {
	return e.Responder.Respond(w, r)
}

// readCSR enforces the content type and normalises base64 bodies the way the TS content-type parser does:
// PEM is kept as sent, base64 loses its newlines and spaces.
func readCSR(ctx context.Context) (string, *estRes, error) {
	r := route.Request(ctx)
	if ct := r.Header.Get("Content-Type"); ct != "" {
		mt, _, err := mime.ParseMediaType(ct)
		if err != nil {
			mt = strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
		}
		if mt != csrContentType {
			return "", &estRes{unsupportedMediaRes{}}, nil
		}
	}
	raw, err := io.ReadAll(http.MaxBytesReader(route.ResponseWriter(ctx), r.Body, maxCSRBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return "", nil, errutil.PayloadTooLarge("Request body is too large")
		}
		return "", nil, errutil.BadRequest("Failed to read request body").WithErr(err)
	}
	csr := string(raw)
	if !strings.Contains(csr, "BEGIN CERTIFICATE REQUEST") {
		csr = strings.ReplaceAll(strings.ReplaceAll(csr, "\n", ""), " ", "")
	}
	if csr == "" {
		return "", nil, errutil.Issues(errutil.TooSmall(errutil.SizeString, 1, ""))
	}
	return csr, nil, nil
}

func (h *Handler) enroll(ctx context.Context, scope service.Scope, authorization string, reenroll bool) (*estRes, error) {
	csr, early, err := readCSR(ctx)
	if early != nil || err != nil {
		return early, err
	}
	body, err := h.svc.Enroll(ctx, service.EnrollInput{
		Scope: scope, Authorization: authorization, CSR: csr, Reenroll: reenroll,
		ClientCert: route.Request(ctx).Header.Get(h.clientCertHeader),
	})
	if errors.Is(err, service.ErrAuthenticationRequired) {
		return &estRes{challengeRes{}}, nil
	}
	if err != nil {
		return nil, err
	}
	return &estRes{&pkcs7Res{body: body}}, nil
}

func (h *Handler) caCerts(ctx context.Context, scope service.Scope) (*estRes, error) {
	body, err := h.svc.CACerts(ctx, scope)
	if err != nil {
		return nil, err
	}
	return &estRes{&pkcs7Res{body: body}}, nil
}

func applicationScope(req *applicationReq) (service.Scope, error) {
	appID, err := parseUUID(req.ApplicationID, "applicationId")
	if err != nil {
		return service.Scope{}, err
	}
	profileID, err := parseUUID(req.ProfileID, "profileId")
	return service.Scope{ApplicationID: appID, ProfileID: profileID}, err
}

// parseUUID mirrors Zod's .uuid(): the canonical 8-4-4-4-12 form in either case.
func parseUUID(value, field string) (uuid.UUID, error) {
	if !validate.IsUUID(value) {
		return uuid.Nil, &errutil.ValidationError{Issues: []errutil.Issue{errutil.InvalidString("uuid", field)}}
	}
	return uuid.MustParse(value), nil
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[identifierReq, estRes]{
		Method: http.MethodPost, Path: "/{identifier}/simpleenroll", OperationID: "postEstSimpleEnroll",
		Hidden: true, RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *identifierReq) (*estRes, error) {
			return h.enroll(ctx, service.Scope{Identifier: req.Identifier}, req.Authorization, false)
		},
	})
	route.Register(r, route.Route[identifierReq, estRes]{
		Method: http.MethodPost, Path: "/{identifier}/simplereenroll", OperationID: "postEstSimpleReenroll",
		Hidden: true, RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *identifierReq) (*estRes, error) {
			return h.enroll(ctx, service.Scope{Identifier: req.Identifier}, req.Authorization, true)
		},
	})
	route.Register(r, route.Route[identifierReq, estRes]{
		Method: http.MethodGet, Path: "/{identifier}/cacerts", OperationID: "getEstCaCerts",
		Hidden: true, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *identifierReq) (*estRes, error) {
			return h.caCerts(ctx, service.Scope{Identifier: req.Identifier})
		},
	})
	route.Register(r, route.Route[applicationReq, estRes]{
		Method: http.MethodPost, Path: "/applications/{applicationId}/profiles/{profileId}/simpleenroll",
		OperationID: "postEstApplicationSimpleEnroll", Hidden: true, RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *applicationReq) (*estRes, error) {
			sc, err := applicationScope(req)
			if err != nil {
				return nil, err
			}
			return h.enroll(ctx, sc, req.Authorization, false)
		},
	})
	route.Register(r, route.Route[applicationReq, estRes]{
		Method: http.MethodPost, Path: "/applications/{applicationId}/profiles/{profileId}/simplereenroll",
		OperationID: "postEstApplicationSimpleReenroll", Hidden: true, RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *applicationReq) (*estRes, error) {
			sc, err := applicationScope(req)
			if err != nil {
				return nil, err
			}
			return h.enroll(ctx, sc, req.Authorization, true)
		},
	})
	route.Register(r, route.Route[applicationReq, estRes]{
		Method: http.MethodGet, Path: "/applications/{applicationId}/profiles/{profileId}/cacerts",
		OperationID: "getEstApplicationCaCerts", Hidden: true, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *applicationReq) (*estRes, error) {
			sc, err := applicationScope(req)
			if err != nil {
				return nil, err
			}
			return h.caCerts(ctx, sc)
		},
	})
}

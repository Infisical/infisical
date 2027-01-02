package handler

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type (
	ocspPostReq struct {
		CaID string `path:"caId"`
	}
	ocspGetReq struct {
		CaID    string `path:"caId"`
		Request string `path:"*"`
	}
)

// ocspRes is a DER OCSPResponse; the responder always answers 200 with any error inside the body.
type ocspRes struct {
	der    []byte
	maxAge int
}

func (o ocspRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "application/ocsp-response")
	if o.maxAge > 0 {
		w.Header().Set("Cache-Control", "public, max-age="+strconv.Itoa(o.maxAge))
	}
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(o.der)
	return err
}

func decodeOcspGetRequest(encoded string) []byte {
	if strings.Contains(encoded, "%") {
		decoded, err := url.PathUnescape(encoded)
		if err != nil {
			return nil
		}
		encoded = decoded
	}
	der, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		der, _ = base64.RawStdEncoding.DecodeString(strings.TrimRight(encoded, "="))
	}
	return der
}

func (h *Handler) answerOcsp(ctx context.Context, caID string, der []byte, allowCaching bool) *ocspRes {
	id, err := uuid.Parse(caID)
	if err != nil || len(der) == 0 || len(der) > service.OcspMaxRequestBytes {
		return &ocspRes{der: service.BuildOcspErrorResponse(service.OcspMalformedRequest)}
	}
	result, err := h.svc.Ocsp(ctx, id, der)
	if err != nil {
		return &ocspRes{der: service.BuildOcspErrorResponse(service.OcspInternalError)}
	}
	res := &ocspRes{der: result.Response}
	if allowCaching {
		res.maxAge = int(result.MaxAge.Seconds())
	}
	return res
}

// RegisterOcsp mounts /api/v1/cert-manager/ocsp, the public OCSP responder (RFC 6960).
func (h *Handler) RegisterOcsp(r *route.Router) {
	tags := []string{"PKI Certificate Authorities"}
	route.Register(r, route.Route[ocspPostReq, ocspRes]{
		Method: http.MethodPost, Path: "/{caId}", OperationID: "postOcspRequest", Tags: tags, Hidden: true,
		RateLimit: ratelimit.OcspLimit,
		Handler: func(ctx context.Context, req *ocspPostReq) (*ocspRes, error) {
			body := route.Request(ctx).Body
			var der []byte
			if body != nil {
				raw, err := io.ReadAll(io.LimitReader(body, service.OcspMaxRequestBytes+1))
				if err != nil && !errors.Is(err, io.EOF) {
					raw = nil
				}
				der = raw
			}
			return h.answerOcsp(ctx, req.CaID, der, false), nil
		},
	})
	route.Register(r, route.Route[ocspGetReq, ocspRes]{
		Method: http.MethodGet, Path: "/{caId}/*", OperationID: "getOcspRequest", Tags: tags, Hidden: true,
		RateLimit: ratelimit.OcspLimit,
		Handler: func(ctx context.Context, req *ocspGetReq) (*ocspRes, error) {
			encoded := strings.TrimSpace(req.Request)
			if encoded == "" || len(encoded) > service.OcspMaxRequestBytes {
				return &ocspRes{der: service.BuildOcspErrorResponse(service.OcspMalformedRequest)}, nil
			}
			return h.answerOcsp(ctx, req.CaID, decodeOcspGetRequest(encoded), true), nil
		},
	})
}

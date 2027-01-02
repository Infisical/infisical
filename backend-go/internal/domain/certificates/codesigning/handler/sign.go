package handler

import (
	"context"
	"encoding/base64"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type signReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     struct {
		Data             string `json:"data" validate:"min=1,max=172"`
		SigningAlgorithm string `json:"signingAlgorithm" validate:"oneof=RSASSA_PSS_SHA_512 RSASSA_PSS_SHA_384 RSASSA_PSS_SHA_256 RSASSA_PKCS1_V1_5_SHA_512 RSASSA_PKCS1_V1_5_SHA_384 RSASSA_PKCS1_V1_5_SHA_256 ECDSA_SHA_512 ECDSA_SHA_384 ECDSA_SHA_256 ED25519 ML_DSA_44 ML_DSA_65 ML_DSA_87" enum:"RSASSA_PSS_SHA_512,RSASSA_PSS_SHA_384,RSASSA_PSS_SHA_256,RSASSA_PKCS1_V1_5_SHA_512,RSASSA_PKCS1_V1_5_SHA_384,RSASSA_PKCS1_V1_5_SHA_256,ECDSA_SHA_512,ECDSA_SHA_384,ECDSA_SHA_256,ED25519,ML_DSA_44,ML_DSA_65,ML_DSA_87"`
		IsDigest         bool   `json:"isDigest"`
		ClientMetadata   *struct {
			Tool                   *string `json:"tool" validate:"omitempty,max=128" doc:"The signing application. Compared against a 'signingApplication' scope on the approval."`
			SigningApplication     *string `json:"signingApplication" validate:"omitempty,max=128" doc:"Alias of 'tool', matching the name this parameter has in an approval's scope."`
			Hostname               *string `json:"hostname" validate:"omitempty,max=256" doc:"The machine the sign call is made from."`
			Command                *string `json:"command" validate:"omitempty,max=32767" doc:"The command line that issued the sign call."`
			OsUsername             *string `json:"osUsername" validate:"omitempty,max=256" doc:"The operating system account running the signing tool."`
			SigningApplicationHash *string `json:"signingApplicationHash" validate:"omitempty,max=64" doc:"SHA-256 checksum of the signing application binary."`
		} `json:"clientMetadata" doc:"Context describing the signing situation. Values here are compared against any scope declared on the approval, and are recorded on the signing operation for audit."`
	}
}

type signRes struct {
	Signature        string `json:"signature"`
	SigningAlgorithm string `json:"signingAlgorithm"`
	SignerID         string `json:"signerId"`
}

func (h *Handler) registerSign(r *route.Router) {
	route.Register(r, route.Route[signReq, signRes]{
		Method: http.MethodPost, Path: "/{signerId}/sign",
		OperationID: "signData", Tags: tags, RateLimit: route.WriteLimit, Auth: readAuth,
		Description: "Sign data using a code signing signer",
		Handler: func(ctx context.Context, req *signReq) (*signRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			in := &models.SigningInput{
				Data: decodeBase64Lenient(req.Body.Data), SigningAlgorithm: req.Body.SigningAlgorithm,
				IsDigest: req.Body.IsDigest, SourceIP: actor.IPAddress,
			}
			if m := req.Body.ClientMetadata; m != nil {
				tool := m.Tool
				if tool == nil {
					tool = m.SigningApplication
				}
				in.ClientMetadata = &models.ClientMetadata{
					Tool: tool, Hostname: m.Hostname, Command: m.Command, OsUsername: m.OsUsername, SigningApplicationHash: m.SigningApplicationHash,
				}
			}
			result, err := h.svc.Sign(ctx, actor, uuid.MustParse(req.SignerID), in)
			if err != nil {
				return nil, err
			}
			signer := result.Signer
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditSign, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name(), SigningAlgorithm: req.Body.SigningAlgorithm,
			})
			if err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, actor, TelemetrySigned, map[string]any{
				"orgId": actor.OrgID.String(), "projectId": signer.ProjectID(), "signerId": req.SignerID,
			})
			return &signRes{Signature: result.Signature, SigningAlgorithm: req.Body.SigningAlgorithm, SignerID: req.SignerID}, nil
		},
	})
}

// decodeBase64Lenient decodes base64 the way Node's Buffer.from(s, "base64") does: URL-safe characters are
// accepted, characters outside the alphabet are skipped, and decoding stops at the first padding character.
func decodeBase64Lenient(s string) []byte {
	var b strings.Builder
	for _, c := range s {
		switch {
		case c == '=':
			return decodeUnpadded(b.String())
		case c == '-':
			b.WriteByte('+')
		case c == '_':
			b.WriteByte('/')
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/':
			b.WriteRune(c)
		}
	}
	return decodeUnpadded(b.String())
}

func decodeUnpadded(s string) []byte {
	if len(s)%4 == 1 {
		s = s[:len(s)-1]
	}
	out, _ := base64.RawStdEncoding.DecodeString(s)
	return out
}

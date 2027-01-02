package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// slugField applies slugSchema({ min: 1, max, field }).
func slugField(field, value string, max int) (string, error) {
	value = strings.TrimSpace(value)
	switch {
	case value == "":
		return "", errutil.Invalid(field+" field must be at least 1 lowercase character", field)
	case utf8.RuneCountInString(value) > max:
		return "", errutil.Invalid(fmt.Sprintf("%s field must be at most %d lowercase characters", field, max), field)
	case !slugPattern.MatchString(value):
		return "", errutil.Invalid(field+" field can only contain lowercase letters, numbers, and hyphens", field)
	}
	return value, nil
}

// trimmedLength applies z.string().trim().min(min).max(max) to an optional field.
func trimmedLength(field string, value *string, min, max int) (*string, error) {
	if value == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*value)
	length := utf8.RuneCountInString(trimmed)
	issue := func(code, message string) error {
		return &errutil.ValidationError{Issues: []errutil.Issue{{Code: code, Message: message, Path: []any{field}}}}
	}
	if length < min {
		return nil, issue("too_small", fmt.Sprintf("String must contain at least %d character(s)", min))
	}
	if length > max {
		return nil, issue("too_big", fmt.Sprintf("String must contain at most %d character(s)", max))
	}
	return &trimmed, nil
}

type agentConnectRes struct {
	GatewayID     string  `json:"gatewayId"`
	DirectAddress *string `json:"directAddress,omitempty"`
	RelayHost     *string `json:"relayHost,omitempty"`
	PKI           struct {
		ServerCertificate      string `json:"serverCertificate"`
		ServerPrivateKey       string `json:"serverPrivateKey"`
		ClientCertificateChain string `json:"clientCertificateChain"`
	} `json:"pki"`
	SSH *agentSSHRes `json:"ssh,omitempty"`
}

type agentSSHRes struct {
	ClientCertificate string `json:"clientCertificate"`
	ClientPrivateKey  string `json:"clientPrivateKey"`
	ServerCAPublicKey string `json:"serverCAPublicKey"`
}

func toAgentConnectRes(in *service.AgentCredentials) *agentConnectRes {
	res := &agentConnectRes{GatewayID: in.GatewayID, DirectAddress: in.DirectAddress, RelayHost: in.RelayHost}
	res.PKI.ServerCertificate = in.Server.ServerCertificate
	res.PKI.ServerPrivateKey = in.Server.ServerPrivateKey
	res.PKI.ClientCertificateChain = in.Server.ClientCertificateChain
	if in.SSH != nil {
		res.SSH = &agentSSHRes{
			ClientCertificate: in.SSH.ClientSSHCert, ClientPrivateKey: in.SSH.ClientSSHPrivateKey, ServerCAPublicKey: in.SSH.ServerCAPublicKey,
		}
	}
	return res
}

// agentConnect reads what register and connect share from the request.
func agentConnect(ctx context.Context, actor *auth.Identity, relayName, directAddress *string) service.AgentConnect {
	in := service.AgentConnect{RelayName: relayName, DirectAddress: directAddress}
	if actor.AuthMode == auth.AuthModeGatewayAccessToken {
		version := actor.TokenVersion
		in.TokenVersion = &version
	}
	if info := auth.HTTPInfoFromContext(ctx); info != nil {
		in.UserAgent = info.UserAgent
	}
	return in
}

func (h *gatewayAgentAudit) recordConnect(ctx context.Context, actor *auth.Identity, connected *service.AgentCredentials, relayName *string) {
	relayHost := ""
	if connected.RelayHost != nil {
		relayHost = *connected.RelayHost
	}
	directAddress := ""
	if connected.DirectAddress != nil {
		directAddress = *connected.DirectAddress
	}
	transports := []string{}
	for _, transport := range models.ListOffered(directAddress, relayHost) {
		transports = append(transports, string(transport))
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type: audit.EventTypeGatewayConnect,
		Metadata: audit.GatewayConnectEventMetadata{
			GatewayID: connected.GatewayID, Name: connected.GatewayName, Transports: transports,
			DirectAddress: connected.DirectAddress, RelayName: relayName,
		},
	}})
}

type gatewayAgentAudit struct{ audit AuditLog }

type registerGatewayReq struct {
	Body struct {
		RelayName     *string `json:"relayName"`
		DirectAddress *string `json:"directAddress"`
		Name          string  `json:"name"`
	}
}

func validateRegisterGateway(_ context.Context, req *registerGatewayReq) error {
	if req.Body.RelayName != nil {
		relayName, err := slugField("relayName", *req.Body.RelayName, 32)
		if err != nil {
			return err
		}
		req.Body.RelayName = &relayName
	}
	directAddress, err := trimmedLength("directAddress", req.Body.DirectAddress, 3, 255)
	if err != nil {
		return err
	}
	req.Body.DirectAddress = directAddress
	name, err := slugField("name", req.Body.Name, 64)
	if err != nil {
		return err
	}
	req.Body.Name = name
	if isBlank(req.Body.RelayName) && isBlank(req.Body.DirectAddress) {
		return errutil.Invalid("Either relayName or directAddress is required")
	}
	return nil
}

func isBlank(value *string) bool { return value == nil || *value == "" }

func (h *GatewayV2Handler) register(ctx context.Context, req *registerGatewayReq) (*agentConnectRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	registered, err := h.svc.Register(ctx, actor, req.Body.Name, agentConnect(ctx, actor, req.Body.RelayName, req.Body.DirectAddress))
	if err != nil {
		return nil, err
	}
	(&gatewayAgentAudit{h.audit}).recordConnect(ctx, actor, registered, req.Body.RelayName)
	return toAgentConnectRes(registered), nil
}

type connectGatewayReq struct {
	Body struct {
		RelayName     *string `json:"relayName"`
		DirectAddress *string `json:"directAddress"`
	}
}

func validateConnectGateway(_ context.Context, req *connectGatewayReq) error {
	relayName, err := trimmedLength("relayName", req.Body.RelayName, 1, 32)
	if err != nil {
		return err
	}
	directAddress, err := trimmedLength("directAddress", req.Body.DirectAddress, 3, 255)
	if err != nil {
		return err
	}
	req.Body.RelayName, req.Body.DirectAddress = relayName, directAddress
	return nil
}

func (h *GatewayV3Handler) connect(ctx context.Context, req *connectGatewayReq) (*agentConnectRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	connected, err := h.svc.Connect(ctx, actor, agentConnect(ctx, actor, req.Body.RelayName, req.Body.DirectAddress))
	if err != nil {
		return nil, err
	}
	(&gatewayAgentAudit{h.audit}).recordConnect(ctx, actor, connected, req.Body.RelayName)
	return toAgentConnectRes(connected), nil
}

// gatewayCapabilities is the heartbeat's capabilities object; Zod strips keys it does not list, so
// only these are stored.
type gatewayCapabilities struct {
	PKCS11                            *bool    `json:"pkcs11,omitempty"`
	PKCS11MlDsa                       *bool    `json:"pkcs11MlDsa,omitempty"`
	PKCS11MlDsaContext                *bool    `json:"pkcs11MlDsaContext,omitempty"`
	SessionLogMaskingBuiltInDetection *bool    `json:"sessionLogMaskingBuiltInDetection,omitempty"`
	ClickhouseNativeProtocol          *bool    `json:"clickhouseNativeProtocol,omitempty"`
	AzureBlobRecording                *bool    `json:"azureBlobRecording,omitempty"`
	OutputMasking                     *bool    `json:"outputMasking,omitempty"`
	ColumnMasking                     *bool    `json:"columnMasking,omitempty"`
	MaxRowsReturned                   *bool    `json:"maxRowsReturned,omitempty"`
	CertificateScan                   *bool    `json:"certificateScan,omitempty"`
	WindowsCertificateScan            *bool    `json:"windowsCertificateScan,omitempty"`
	AdcsKerberos                      *bool    `json:"adcsKerberos,omitempty"`
	KubernetesCertificateScan         *bool    `json:"kubernetesCertificateScan,omitempty"`
	IacRuns                           *bool    `json:"iacRuns,omitempty"`
	SupportedAccountTypes             []string `json:"supported_account_types,omitempty" validate:"omitempty,max=64,dive,max=64"`
}

type heartbeatReq struct {
	// Body is nullish in TS: null and an absent body both mean no report.
	Body *struct {
		Capabilities *gatewayCapabilities `json:"capabilities"`
	}
}

func validateHeartbeat(_ context.Context, req *heartbeatReq) error {
	if req.Body == nil || req.Body.Capabilities == nil {
		return nil
	}
	types := req.Body.Capabilities.SupportedAccountTypes
	for i := range types {
		types[i] = strings.TrimSpace(types[i])
	}
	return nil
}

func (h *GatewayV2Handler) heartbeat(ctx context.Context, req *heartbeatReq) (*messageRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	var capabilities json.RawMessage
	if req.Body != nil && req.Body.Capabilities != nil {
		if capabilities, err = json.Marshal(req.Body.Capabilities); err != nil {
			return nil, err
		}
	}
	userAgent := ""
	if info := auth.HTTPInfoFromContext(ctx); info != nil {
		userAgent = info.UserAgent
	}
	if err := h.svc.Heartbeat(ctx, actor, capabilities, userAgent); err != nil {
		return nil, err
	}
	return &messageRes{Message: "Successfully triggered heartbeat"}, nil
}

func (h *GatewayV2Handler) triggerHeartbeat(ctx context.Context, req *gatewayIDReq) (*messageRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := h.svc.TriggerHeartbeat(ctx, actor, req.ID); err != nil {
		return nil, err
	}
	return &messageRes{Message: "Successfully triggered heartbeat"}, nil
}

// pamSessionKeyRes is the raw key: Fastify sends a Buffer as application/octet-stream.
type pamSessionKeyRes []byte

func (k *pamSessionKeyRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(*k)
	return err
}

func (h *GatewayV2Handler) pamSessionKey(ctx context.Context, _ *route.Empty) (*pamSessionKeyRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	key, err := h.svc.PamSessionKey(ctx, actor)
	if err != nil {
		return nil, err
	}
	res := pamSessionKeyRes(key)
	return &res, nil
}

package providers

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const k8sRequestTimeout = 10 * time.Second

var (
	k8sURLPattern       = regexp.MustCompile(`^https?://.+`)
	k8sNamespacePattern = regexp.MustCompile(`^[A-Za-z0-9-]+$`)
)

// Kubernetes leases service account tokens. A static configuration issues tokens for one existing service
// account; a dynamic one creates a service account and role binding per lease and deletes them on revocation.
type Kubernetes struct {
	Dial DialFunc
}

type k8sInputs struct {
	url                   string
	clusterToken          string
	ca                    string
	sslEnabled            bool
	sslRejectUnauthorized bool
	dynamic               bool
	serviceAccountName    string
	namespace             string
	audiences             []string
	roleType              string
	role                  string
	authMethod            string
	gatewayID             string
	gatewayPoolID         string
}

func parseK8sInputs(in Inputs) (*k8sInputs, error) {
	p := &k8sInputs{
		url: str(in, "url"), clusterToken: strings.TrimSpace(str(in, "clusterToken")), ca: str(in, "ca"),
		sslEnabled: boolean(in, "sslEnabled", false), sslRejectUnauthorized: boolean(in, "sslRejectUnauthorized", true),
		serviceAccountName: strings.TrimSpace(str(in, "serviceAccountName")), namespace: strings.TrimSpace(str(in, "namespace")),
		audiences: strList(in, "audiences"), roleType: str(in, "roleType"), role: strings.TrimSpace(str(in, "role")),
		authMethod: str(in, "authMethod"), gatewayID: str(in, "gatewayId"), gatewayPoolID: str(in, "gatewayPoolId"),
	}
	if p.authMethod == "" {
		p.authMethod = "api"
	}
	if p.authMethod != "api" && p.authMethod != "gateway" {
		return nil, errutil.Invalid("Invalid enum value. Expected 'gateway' | 'api'", "authMethod")
	}
	switch str(in, "credentialType") {
	case "static":
		if p.serviceAccountName == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", "serviceAccountName")
		}
		if strings.Contains(p.namespace, ",") {
			return nil, errutil.Invalid("Namespace must be a single value, not a comma-separated list", "namespace")
		}
		if p.namespace != "" && !k8sNamespacePattern.MatchString(p.namespace) {
			return nil, errutil.Invalid("Invalid namespace format", "namespace")
		}
	case "dynamic":
		p.dynamic = true
		for _, ns := range strings.Split(p.namespace, ",") {
			if ns = strings.TrimSpace(ns); !k8sNamespacePattern.MatchString(ns) {
				return nil, errutil.Invalid("Must be a valid comma-separated list of namespace values", "namespace")
			}
		}
		if p.roleType != "cluster-role" && p.roleType != "role" {
			return nil, errutil.Invalid("Invalid enum value. Expected 'cluster-role' | 'role'", "roleType")
		}
		if p.role == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", "role")
		}
	default:
		return nil, errutil.Invalid("Invalid discriminator value. Expected 'static' | 'dynamic'", "credentialType")
	}
	if p.namespace == "" {
		return nil, errutil.Invalid("String must contain at least 1 character(s)", "namespace")
	}
	if p.url != "" && !k8sURLPattern.MatchString(p.url) {
		return nil, errutil.Invalid("Invalid URL. Must start with http:// or https:// (e.g. https://example.com)", "url")
	}
	if p.gatewayID != "" && p.gatewayPoolID != "" {
		return nil, errutil.Invalid("Cannot specify both a gateway and a gateway pool", "gatewayPoolId")
	}
	if p.authMethod == "gateway" && p.gatewayID == "" && p.gatewayPoolID == "" {
		return nil, errutil.Invalid("When auth method is set to Gateway, a gateway or gateway pool must be selected", "gatewayId")
	}
	if p.authMethod == "api" {
		if p.clusterToken == "" {
			return nil, errutil.Invalid("When auth method is set to Token, a cluster token must be provided", "clusterToken")
		}
		if p.url == "" {
			return nil, errutil.Invalid("When auth method is set to Token, a cluster URL must be provided", "url")
		}
	}
	return p, nil
}

func (Kubernetes) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseK8sInputs(in)
	if err != nil {
		return nil, err
	}
	out := Inputs{}
	for k, v := range in {
		out[k] = v
	}
	out["authMethod"], out["sslEnabled"], out["sslRejectUnauthorized"] = p.authMethod, p.sslEnabled, p.sslRejectUnauthorized
	for _, key := range []string{"clusterToken", "serviceAccountName", "namespace", "role"} {
		if _, set := in[key]; set {
			out[key] = strings.TrimSpace(str(in, key))
		}
	}
	return out, nil
}

// k8sAPI is one connection's worth of calls to the Kubernetes API server.
type k8sAPI struct {
	client  *http.Client
	baseURL string
	token   string
}

func (k Kubernetes) api(p *k8sInputs) (*k8sAPI, error) {
	if p.authMethod == "gateway" || p.gatewayID != "" || p.gatewayPoolID != "" {
		return nil, errutil.NotImplemented("Kubernetes dynamic secrets through a gateway are not supported in this version")
	}
	target, err := url.Parse(p.url)
	if err != nil || target.Hostname() == "" {
		return nil, errutil.BadRequest("Invalid URL")
	}
	port := target.Port()
	if port == "" {
		port = "443"
	}
	transport := &http.Transport{DialContext: k.Dial, ForceAttemptHTTP2: true}
	if p.ca != "" && p.sslEnabled {
		pool, err := caPool(p.ca)
		if err != nil {
			return nil, err
		}
		transport.TLSClientConfig = &tls.Config{RootCAs: pool, InsecureSkipVerify: !p.sslRejectUnauthorized, MinVersion: tls.VersionTLS12} //nolint:gosec // the dynamic secret turned verification off
	}
	return &k8sAPI{
		client:  &http.Client{Transport: transport, Timeout: k8sRequestTimeout},
		baseURL: target.Scheme + "://" + target.Hostname() + ":" + port,
		token:   p.clusterToken,
	}, nil
}

// k8sError carries the API server's message, which is what the TS port reports.
type k8sError struct{ message string }

func (e *k8sError) Error() string { return e.message }

func (a *k8sAPI) call(ctx context.Context, method, path string, body, out any) error {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.baseURL+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.token)
	res, err := a.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close() //nolint:errcheck // read-only
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode >= 300 {
		var status struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(raw, &status) == nil && status.Message != "" {
			return &k8sError{status.Message}
		}
		if len(raw) > 0 {
			return &k8sError{string(raw)}
		}
		return &k8sError{"Request failed with status code " + res.Status[:3]}
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func k8sRoleBindingPath(p *k8sInputs, namespace, name string) string {
	if p.roleType == "cluster-role" {
		return "/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/" + name
	}
	return "/apis/rbac.authorization.k8s.io/v1/namespaces/" + namespace + "/rolebindings/" + name
}

// createServiceAccount creates the account and binds the configured role to it.
func (a *k8sAPI) createServiceAccount(ctx context.Context, p *k8sInputs, namespace, name string) error {
	if err := a.call(ctx, http.MethodPost, "/api/v1/namespaces/"+namespace+"/serviceaccounts",
		map[string]any{"metadata": map[string]any{"name": name, "namespace": namespace}}, nil); err != nil {
		return err
	}
	metadata := map[string]any{"name": name + "-role-binding"}
	kind := "ClusterRole"
	if p.roleType == "role" {
		metadata["namespace"], kind = namespace, "Role"
	}
	bindingsPath := strings.TrimSuffix(k8sRoleBindingPath(p, namespace, ""), "/")
	return a.call(ctx, http.MethodPost, bindingsPath, map[string]any{
		"metadata": metadata,
		"roleRef":  map[string]any{"kind": kind, "name": p.role, "apiGroup": "rbac.authorization.k8s.io"},
		"subjects": []any{map[string]any{"kind": "ServiceAccount", "name": name, "namespace": namespace}},
	}, nil)
}

func (a *k8sAPI) deleteServiceAccount(ctx context.Context, p *k8sInputs, namespace, name string) error {
	if err := a.call(ctx, http.MethodDelete, k8sRoleBindingPath(p, namespace, name+"-role-binding"), nil, nil); err != nil {
		return err
	}
	return a.call(ctx, http.MethodDelete, "/api/v1/namespaces/"+namespace+"/serviceaccounts/"+name, nil, nil)
}

func (a *k8sAPI) requestToken(ctx context.Context, p *k8sInputs, namespace, name string, expirationSeconds int) (string, error) {
	spec := map[string]any{"expirationSeconds": expirationSeconds}
	if len(p.audiences) > 0 {
		spec["audiences"] = p.audiences
	}
	var res struct {
		Status struct {
			Token string `json:"token"`
		} `json:"status"`
	}
	err := a.call(ctx, http.MethodPost, "/api/v1/namespaces/"+namespace+"/serviceaccounts/"+name+"/token", map[string]any{"spec": spec}, &res)
	return res.Status.Token, err
}

// ValidateConnection reads the static account, or creates, uses and deletes a throwaway account in every namespace.
func (k Kubernetes) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	p, err := parseK8sInputs(in)
	if err != nil {
		return err
	}
	api, err := k.api(p)
	if err != nil {
		return err
	}
	if !p.dynamic {
		err = api.call(ctx, http.MethodGet, "/api/v1/namespaces/"+p.namespace+"/serviceaccounts/"+p.serviceAccountName, nil, nil)
	} else {
		name := "dynamic-secret-sa-" + strings.ToLower(randomString(alphaNumeric, 10))
		for _, namespace := range strings.Split(p.namespace, ",") {
			namespace = strings.TrimSpace(namespace)
			if err = api.probeNamespace(ctx, p, namespace, name); err != nil {
				break
			}
		}
	}
	if err != nil {
		return connectFailed(errorMessage(err), p.clusterToken)
	}
	return nil
}

func (a *k8sAPI) probeNamespace(ctx context.Context, p *k8sInputs, namespace, name string) error {
	err := a.createServiceAccount(ctx, p, namespace, name)
	if err == nil {
		_, err = a.requestToken(ctx, p, namespace, name, 600)
	}
	if err == nil {
		err = a.deleteServiceAccount(ctx, p, namespace, name)
	}
	if err == nil {
		return nil
	}
	kind := "Cluster Role"
	if p.roleType == "role" {
		kind = "Role"
	}
	return &k8sError{err.Error() + ". You may need to manually clean up the following resources in namespace \"" + namespace +
		"\": Service Account - " + name + ", " + kind + " Binding - " + name + "-role-binding."}
}

func (k Kubernetes) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseK8sInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	name, err := generateUsername(req, usernameOptions{Lowercase: true, Length: 10, Prefix: "dynamic-secret-sa-"})
	if err != nil {
		return nil, err
	}
	var requested string
	if req.Config != nil && req.Config.Namespace != nil {
		requested = *req.Config.Namespace
	}
	api, err := k.api(p)
	if err != nil {
		return nil, err
	}
	expirationSeconds := int(time.Until(req.ExpireAt) / time.Second)

	var token string
	if !p.dynamic {
		if requested != "" && requested != p.namespace {
			return nil, createFailed(fmt.Errorf("Namespace %s is not allowed. Allowed namespace: %s.", requested, p.namespace), p.clusterToken)
		}
		name = p.serviceAccountName
		token, err = api.requestToken(ctx, p, p.namespace, name, expirationSeconds)
	} else {
		allowed := strings.Split(p.namespace, ",")
		for i := range allowed {
			allowed[i] = strings.TrimSpace(allowed[i])
		}
		if requested != "" && !slices.Contains(allowed, requested) {
			return nil, createFailed(fmt.Errorf("Namespace %s is not allowed. Allowed namespaces: %s", requested, strings.Join(allowed, ", ")), p.clusterToken)
		}
		namespace := requested
		if namespace == "" {
			namespace = allowed[0]
		}
		err = api.createServiceAccount(ctx, p, namespace, name)
		if err == nil {
			token, err = api.requestToken(ctx, p, namespace, name, expirationSeconds)
		}
	}
	if err != nil {
		return nil, createFailed(errorMessage(err), p.clusterToken)
	}
	return &Issued{EntityID: name, Data: map[string]any{"TOKEN": token}}, nil
}

// Revoke deletes a dynamic lease's account and binding. Static tokens expire on their own.
func (k Kubernetes) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseK8sInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	if !p.dynamic {
		return req.EntityID, nil
	}
	api, err := k.api(p)
	if err != nil {
		return "", err
	}
	namespace := strings.TrimSpace(strings.Split(p.namespace, ",")[0])
	if req.Config != nil && req.Config.Namespace != nil {
		namespace = *req.Config.Namespace
	}
	if err := api.deleteServiceAccount(ctx, p, namespace, req.EntityID); err != nil {
		return "", revokeFailed(errorMessage(err), req.EntityID, p.clusterToken)
	}
	return req.EntityID, nil
}

func (Kubernetes) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (Kubernetes) PersistedLeaseFields() []string { return nil }

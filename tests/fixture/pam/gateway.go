// Package pam holds Privileged Access Management fixtures.
package pam

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/harness/infisical"
	"github.com/Infisical/infisical/tests/infra"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Gateway is what an account reaches its target through.
type Gateway struct {
	ID   uuid.UUID
	Name string
}

// NewOfflineGateway registers a gateway that never connects; Infisical skips connection tests through it.
func NewOfflineGateway(tt *testing.T, tn *harness.Tenant) Gateway {
	tt.Helper()
	name := "gw-" + id.Short() + id.Short()
	return Gateway{ID: createGateway(tt, tn, name), Name: name}
}

// ConnectedGateway is played by the test over the API; nothing listens on its relay.
type ConnectedGateway struct {
	Gateway
	RelayHost string
	// API carries the gateway's own access token, for the calls a gateway makes.
	API *api.ClientWithResponses
}

func NewConnectedGateway(tt *testing.T, tn *harness.Tenant) ConnectedGateway {
	tt.Helper()
	suffix := id.Short() + id.Short()
	relayName := "rl-" + suffix
	relayHost := relayName + ".relay.test"
	createRelay(tt, tn, relayName, relayHost)

	gwName := "gw-" + suffix
	gwID := createGateway(tt, tn, gwName)
	agent := EnrollGateway(tt, tn, gwID)
	connected, err := agent.ConnectGatewayWithResponse(tt.Context(), api.ConnectGatewayJSONRequestBody{RelayName: &relayName})
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, connected.StatusCode(), "connecting the gateway: %s", apierr.Body(connected.Body))

	// Its answer only reports that nothing answers the probe; the capabilities are stored first.
	_, err = agent.GatewayHeartbeatWithBodyWithResponse(tt.Context(), "application/json",
		JSONBody(tt, map[string]any{"capabilities": map[string]any{"outputMasking": true}}))
	require.NoError(tt, err)

	return ConnectedGateway{Gateway: Gateway{ID: gwID, Name: gwName}, RelayHost: relayHost, API: agent}
}

func EnrollGateway(tt *testing.T, tn *harness.Tenant, gatewayID uuid.UUID) *api.ClientWithResponses {
	tt.Helper()
	// Gateway login is rate limited per source address, so each enrollment comes from its own.
	from := infisical.ForwardedFor(fmt.Sprintf("10.%d.%d.%d", 1+rand.IntN(254), rand.IntN(256), 1+rand.IntN(254)))
	login, err := tn.Anonymous(tt, from).LoginGatewayWithBodyWithResponse(tt.Context(), "application/json",
		JSONBody(tt, map[string]any{"method": "token", "token": mintGatewayToken(tt, tn, gatewayID)}))
	require.NoError(tt, err)
	require.NotNilf(tt, login.JSON200, "logging in as the gateway returned %d: %s", login.StatusCode(), apierr.Body(login.Body))
	return tn.Client(tt, login.JSON200.AccessToken)
}

// NewGateway runs a real relay and gateway; use it only where a real dial is the claim.
func NewGateway(tt *testing.T, tn *harness.Tenant) Gateway {
	tt.Helper()
	return startGateway(tt, tn, true, false).Gateway
}

// DirectGateway listens for Infisical's direct dials at Address.
type DirectGateway struct {
	Gateway
	Address string
}

// NewDirectGateway runs a real gateway with no relay; Infisical Cloud refuses one.
func NewDirectGateway(tt *testing.T, tn *harness.Tenant) DirectGateway {
	tt.Helper()
	return startGateway(tt, tn, false, true)
}

// NewDualGateway runs a real relay and a gateway that also listens for direct dials.
func NewDualGateway(tt *testing.T, tn *harness.Tenant) DirectGateway {
	tt.Helper()
	return startGateway(tt, tn, true, true)
}

const directPort = "8443"

func startGateway(tt *testing.T, tn *harness.Tenant, withRelay, direct bool) DirectGateway {
	tt.Helper()
	holdGatewaySlot(tt)
	domain := harness.From(tt).App().BaseURL(infra.Internal)
	suffix := id.Short() + id.Short()
	gwName := "gw-" + suffix
	gwParts := testParts("pam-gateway", suffix)
	args := []string{"gateway", "start", gwName}
	ready := []infra.Ready{infra.ForLog("Gateway is reachable by Infisical")}

	if withRelay {
		relayName := "rl-" + suffix
		relayHost := infra.ContainerName(testParts("pam-relay", suffix))
		relayID := createRelay(tt, tn, relayName, relayHost)
		runAgent(tt, testParts("pam-relay", suffix), infra.ForLog("Relay server started successfully"), nil, "relay", "start", "--type=org", "--name="+relayName,
			"--host="+relayHost, "--enroll-method=token", "--token="+mintRelayToken(tt, tn, relayID), "--domain="+domain)
		args = append(args, "--target-relay-name="+relayName)
		ready = append(ready, infra.ForLog("Relay connection established for gateway"))
	}
	var address string
	if direct {
		address = infra.ContainerName(gwParts) + ":" + directPort
		args = append(args, "--listen-address="+address)
		ready = append(ready, infra.ForLog("Direct gateway listener started"))
	}

	gwID := createGateway(tt, tn, gwName)
	args = append(args, "--enroll-method=token", "--token="+mintGatewayToken(tt, tn, gwID), "--domain="+domain)
	runAgent(tt, gwParts, infra.ForAll(ready...), tn.Module(tt, fakenet.Key, "harness.Shared").(*fakenet.Handle), args...)

	wait.Until(tt, "Infisical reaching the gateway on each of its transports", func() bool {
		res, err := tn.Admin.API.GetGatewayWithResponse(tt.Context(), gwID)
		if err != nil || res.JSON200 == nil {
			return false
		}
		gw := res.JSON200
		relayUp := !withRelay || (gw.RelayId != nil && gw.Heartbeat != nil)
		directUp := !direct || gw.DirectHeartbeat != nil
		return relayUp && directUp
	})
	return DirectGateway{Gateway: Gateway{ID: gwID, Name: gwName}, Address: address}
}

// More concurrent relay and gateway pairs starve the shared instance.
const gatewaySlots = 4

// Non-blocking tries so a test holding a slot never waits on itself.
func holdGatewaySlot(tt *testing.T) {
	tt.Helper()
	var held *os.File
	wait.Until(tt, "a free PAM gateway slot", func() bool {
		for i := range gatewaySlots {
			path := filepath.Join(os.TempDir(), fmt.Sprintf("%s-pam-gateway-slot-%d.lock", infra.Prefix, i))
			f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
			if err != nil {
				continue
			}
			if syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) == nil {
				held = f
				return true
			}
			_ = f.Close()
		}
		return false
	}, wait.Timeout(3*time.Minute))
	tt.Cleanup(func() {
		_ = syscall.Flock(int(held.Fd()), syscall.LOCK_UN)
		_ = held.Close()
	})
}

func testParts(module, scopeID string) infra.NameParts {
	return infra.NameParts{Scope: infra.Test, ScopeID: scopeID, Module: module}
}

const (
	agentStartupTimeout = 90 * time.Second
	agentRunAttempts    = 3
)

// With fn set, the agent resolves through fakenet so the SaaS it dials reaches its fake.
func runAgent(tt *testing.T, parts infra.NameParts, ready infra.Ready, fn *fakenet.Handle, args ...string) {
	tt.Helper()
	name := infra.ContainerName(parts)
	runner := infra.NewRunner(infra.Workspace(), infra.NewLogger())
	var c infra.Container
	var err error
	for range agentRunAttempts {
		spec := infra.ContainerSpec{
			Name:           name,
			Image:          harness.From(tt).App().Image().Ref,
			Command:        append([]string{"infisical"}, args...),
			Alias:          name,
			Network:        infra.NetworkName,
			Labels:         infra.Labels(parts, infra.Workspace()),
			IP:             agentIP(),
			Ready:          ready,
			StartupTimeout: agentStartupTimeout,
		}
		if fn != nil {
			spec.DNS = []string{fn.Resolver()}
			spec.Files = []infra.File{{Src: fn.CAPEMFile(), Dst: fakenet.CAPath}}
			spec.Env = map[string]string{"SSL_CERT_FILE": fakenet.CAPath}
		}
		c, err = runner.Run(tt.Context(), spec)
		if err == nil {
			break
		}
		// Run drops a container it created but could not start, and a retry under the same name would adopt it.
		removeContainer(tt, name)
		if !strings.Contains(strings.ToLower(err.Error()), "address already in use") {
			break
		}
	}
	require.NoErrorf(tt, err, "starting %s", name)
	tt.Cleanup(func() {
		ctx := context.WithoutCancel(tt.Context())
		if tt.Failed() {
			if logs, err := c.Logs(ctx); err == nil {
				tt.Logf("%s logs:\n%s", name, logs)
			}
		}
		if err := c.Stop(ctx); err != nil {
			tt.Errorf("stopping %s: %v", name, err)
		}
	})
}

func removeContainer(tt *testing.T, name string) {
	tt.Helper()
	out, err := exec.CommandContext(context.WithoutCancel(tt.Context()), "docker", "rm", "-f", name).CombinedOutput()
	if err != nil && !strings.Contains(string(out), "No such container") {
		tt.Logf("removing %s after a failed start: %v: %s", name, err, out)
	}
}

// Enrollment is rate limited per source address and Docker reuses freed addresses at once.
func agentIP() string {
	return fmt.Sprintf("10.201.%d.%d", 128+rand.IntN(127), 1+rand.IntN(254))
}

var tokenAuth = map[string]any{"method": "token"}

func createRelay(tt *testing.T, tn *harness.Tenant, name, host string) uuid.UUID {
	tt.Helper()
	res, err := tn.Admin.API.CreateRelayWithBodyWithResponse(tt.Context(), "application/json",
		JSONBody(tt, map[string]any{"name": name, "host": host, "authMethod": tokenAuth}))
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "creating a relay: %s", apierr.Body(res.Body))
	return decodeID(tt, res.Body)
}

func createGateway(tt *testing.T, tn *harness.Tenant, name string) uuid.UUID {
	tt.Helper()
	res, err := tn.Admin.API.CreateGatewayWithBodyWithResponse(tt.Context(), "application/json",
		JSONBody(tt, map[string]any{"name": name, "authMethod": tokenAuth}))
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "creating a gateway: %s", apierr.Body(res.Body))
	return decodeID(tt, res.Body)
}

func mintRelayToken(tt *testing.T, tn *harness.Tenant, relayID uuid.UUID) string {
	tt.Helper()
	res, err := tn.Admin.API.MintRelayEnrollmentTokenWithResponse(tt.Context(), relayID)
	require.NoError(tt, err)
	require.NotNilf(tt, res.JSON200, "minting a relay enrollment token: %s", apierr.Body(res.Body))
	return res.JSON200.Token
}

func mintGatewayToken(tt *testing.T, tn *harness.Tenant, gatewayID uuid.UUID) string {
	tt.Helper()
	res, err := tn.Admin.API.MintGatewayEnrollmentTokenWithResponse(tt.Context(), gatewayID)
	require.NoError(tt, err)
	require.NotNilf(tt, res.JSON200, "minting a gateway enrollment token: %s", apierr.Body(res.Body))
	return res.JSON200.Token
}

func decodeID(tt *testing.T, body []byte) uuid.UUID {
	tt.Helper()
	var v struct {
		ID uuid.UUID `json:"id"`
	}
	require.NoError(tt, json.Unmarshal(body, &v))
	require.NotEqualf(tt, uuid.Nil, v.ID, "no id in %s", apierr.Body(body))
	return v.ID
}

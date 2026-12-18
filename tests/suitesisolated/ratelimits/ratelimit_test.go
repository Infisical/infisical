package ratelimits_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fakes/smtp"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/harness/infisical"
	"github.com/Infisical/infisical/tests/internal/spec"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/stretchr/testify/require"
)

func TestRateLimit_Read(t *testing.T) {
	h := harness.From(t)

	t.Run("should answer 429 with the retry message past the plan's read limit", func(t *testing.T) {

		// Setup
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().With(license.ReadRateLimit, 3)))
		caller := tn.Client(t, tn.Admin.Token, infisical.ForwardedFor(sourceIP()))
		require.Equal(t, []int{200, 200, 200}, readOrg(t, tn, caller, 3))

		// Action
		res, err := caller.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusTooManyRequests, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "Rate limit exceeded. Please try again in")
	})

	t.Run("should apply a raised plan limit", func(t *testing.T) {
		spec.Why(t, `Counted for a caller that made no request before the raise, so the result
			cannot come from the old bucket expiring.`)

		// Setup
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().With(license.ReadRateLimit, 2)))
		before := tn.Client(t, tn.Admin.Token, infisical.ForwardedFor(sourceIP()))
		require.Equal(t, []int{200, 200, 429}, readOrg(t, tn, before, 3))
		member := tn.NewUser(t, harness.OrgRole("admin"))

		// Action
		tn.SetPlan(t, license.Enterprise().With(license.ReadRateLimit, 5))

		// Assert
		after := tn.Client(t, member.Token, infisical.ForwardedFor(sourceIP()))
		require.Equal(t, []int{200, 200, 200, 200, 200, 429}, readOrg(t, tn, after, 6))
	})

	t.Run("should keep counting a caller that changes source IP", func(t *testing.T) {

		// Setup
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().With(license.ReadRateLimit, 2)))
		exhausted := tn.Client(t, tn.Admin.Token, infisical.ForwardedFor(sourceIP()))
		require.Equal(t, []int{200, 200, 429}, readOrg(t, tn, exhausted, 3))
		moved := tn.Client(t, tn.Admin.Token, infisical.ForwardedFor(sourceIP()))

		// Action
		res, err := moved.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusTooManyRequests, res.StatusCode(), res.Body)
	})

	t.Run("should leave other callers on the same source IP unaffected", func(t *testing.T) {

		// Setup
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().With(license.ReadRateLimit, 2)))
		ip := sourceIP()
		exhausted := tn.Client(t, tn.Admin.Token, infisical.ForwardedFor(ip))
		require.Equal(t, []int{200, 200, 429}, readOrg(t, tn, exhausted, 3))
		member := tn.NewUser(t, harness.OrgRole("admin"))
		other := tn.Client(t, member.Token, infisical.ForwardedFor(ip))

		// Action
		res, err := other.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	})
}

func TestRateLimit_InviteMail(t *testing.T) {
	h := harness.From(t)

	t.Run("should limit invite mail sends and send no extra mail", func(t *testing.T) {

		// Setup
		tn := h.NewTenant(t)
		caller := tn.Client(t, tn.Admin.Token, infisical.ForwardedFor(sourceIP()))
		first, second, third := tn.Email("first"), tn.Email("second"), tn.Email("third")
		for _, addr := range []string{first, second} {
			res := inviteWith(t, tn, caller, addr)
			requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		}

		// Action
		res := inviteWith(t, tn, caller, third)

		// Assert
		requireStatus(t, http.StatusTooManyRequests, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "Rate limit exceeded")
		inbox := tn.Mail(t)
		inbox.Expect(t, first, smtp.Subject("invitation"))
		inbox.Expect(t, second, smtp.Subject("invitation"))
		inbox.ExpectNoEvent[smtp.MessageReceived](t, func(e smtp.MessageReceived) bool { return e.Recipient == third })
		require.Nil(t, fixture.MembershipOf(t, tn, third))
	})
}

func TestRateLimit_OrgCeiling(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse every caller in the org once its requests pass the plan's org ceiling", func(t *testing.T) {
		spec.Why(t, `Reads until the first refusal rather than counting exactly, because creating the tenant,
			the second user and the plan also count against the ceiling. The per-caller read limit stays at
			the ceiling, so the second user's refusal can only come from the shared org count.`)

		// Setup
		tn := h.NewTenant(t)
		member := tn.NewUser(t, harness.OrgRole("admin"))
		tn.SetPlan(t, license.Enterprise().With(license.OrgRateLimit, 5))
		admin := tn.Client(t, tn.Admin.Token, infisical.ForwardedFor(sourceIP()))
		statuses := readOrgUntil(t, tn, admin, http.StatusTooManyRequests, 20)
		require.Equal(t, http.StatusTooManyRequests, statuses[len(statuses)-1], "statuses %v", statuses)
		other := tn.Client(t, member.Token, infisical.ForwardedFor(sourceIP()))

		// Action
		res, err := other.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusTooManyRequests, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "organization's rate limit was exceeded")
	})
}

// readOrgUntil reads the org until it answers stop, at most n times, and returns each status.
func readOrgUntil(t *testing.T, tn *harness.Tenant, c *api.ClientWithResponses, stop, n int) []int {
	t.Helper()
	out := make([]int, 0, n)
	for range n {
		res, err := c.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())
		require.NoError(t, err)
		out = append(out, res.StatusCode())
		if res.StatusCode() == stop {
			break
		}
	}
	return out
}

// readOrg reads the org n times and returns each status.
func readOrg(t *testing.T, tn *harness.Tenant, c *api.ClientWithResponses, n int) []int {
	t.Helper()
	out := make([]int, 0, n)
	for range n {
		res, err := c.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())
		require.NoError(t, err)
		out = append(out, res.StatusCode())
	}
	return out
}

func inviteWith(t *testing.T, tn *harness.Tenant, c *api.ClientWithResponses, addr string) *api.InviteUsersToOrganizationResponse {
	t.Helper()
	res, err := c.InviteUsersToOrganizationWithResponse(t.Context(), api.InviteUsersToOrganizationJSONRequestBody{
		InviteeEmails:        []openapi_types.Email{openapi_types.Email(addr)},
		OrganizationId:       tn.OrgID.String(),
		OrganizationRoleSlug: new("member"),
	})
	require.NoError(t, err)
	return res
}

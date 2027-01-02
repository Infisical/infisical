package service

import (
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

func TestListKempVirtualServices(t *testing.T) {
	for _, tc := range []struct {
		name, body, message string
		want                []KempVirtualService
	}{
		{
			name: "entries",
			body: `<Response stat="200" code="ok"><Success><Data>
				<VS><Index>0</Index><NickName>edge</NickName><VSAddress>10.0.0.1</VSAddress><VSPort>443</VSPort><Protocol>tcp</Protocol></VS>
				<VS><NickName>skip</NickName></VS>
				<VS><Index>2</Index></VS>
				</Data></Success></Response>`,
			want: []KempVirtualService{{ID: "0", Name: "edge", Address: "10.0.0.1", Port: 443, Protocol: "tcp"}, {ID: "2"}},
		},
		{name: "empty", body: `<Response stat="200" code="ok"><Success><Data/></Success></Response>`, want: []KempVirtualService{}},
		{name: "rejected", body: `<Response stat="403" code="fail"><Error>Access denied</Error></Response>`, message: "Access denied"},
		{name: "malformed", body: `gateway maintenance`, message: "the LoadMaster rejected the request"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			testPassword := uuid.NewString()
			lookups, connector := newFixedHostTestLookups(t, models.AppKempLoadMaster, func(w http.ResponseWriter, req *http.Request) {
				assert.Equal(t, "kemp.example:8443", req.Host)
				assert.Equal(t, "/access/listvs", req.URL.Path)
				username, password, ok := req.BasicAuth()
				assert.True(t, ok)
				assert.Equal(t, "username", username)
				assert.Equal(t, testPassword, password)
				_, _ = w.Write([]byte(tc.body))
			}, map[string]any{"hostname": "kemp.example", "username": "username", "password": testPassword})
			got, err := lookups.ListKempVirtualServices(t.Context(), &auth.Identity{}, connector.connection.ID)
			if tc.message != "" {
				requireBadRequest(t, err, "Unable to list Virtual Services: "+tc.message)
				require.Empty(t, connector.saved)
				return
			}
			require.NoError(t, err)
			require.Equal(t, tc.want, got)
		})
	}
}

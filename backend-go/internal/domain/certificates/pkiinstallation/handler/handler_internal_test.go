package handler

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestUpdateBodyTellsAbsentFromNull(t *testing.T) {
	for raw, want := range map[string]keystorePassword{
		`{}`:                          {},
		`{"keystorePassword":null}`:   {Present: true},
		`{"keystorePassword":"pass"}`: {Present: true, Value: func() *string { s := "pass"; return &s }()},
	} {
		var body updateBody
		require.NoError(t, json.Unmarshal([]byte(raw), &body), raw)
		require.Equal(t, want, body.KeystorePassword, raw)
	}
}

func TestValidateUpdateBoundsThePassword(t *testing.T) {
	for _, tc := range []struct {
		password string
		code     string
	}{{"", "too_small"}, {strings.Repeat("a", 1025), "too_big"}, {"ok", ""}} {
		req := &updateReq{Body: updateBody{KeystorePassword: keystorePassword{Present: true, Value: &tc.password}}}
		err := validateUpdate(t.Context(), req)
		if tc.code == "" {
			require.NoError(t, err)
			continue
		}
		var v *errutil.ValidationError
		require.True(t, errors.As(err, &v))
		require.Equal(t, tc.code, v.Issues[0].Code)
		require.Equal(t, []any{"keystorePassword"}, v.Issues[0].Path)
	}
}

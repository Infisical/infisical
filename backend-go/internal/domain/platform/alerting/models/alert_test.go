package models

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestAlertCreation(t *testing.T) {
	in := &AlertRecord{Name: "Expiry", Scope: Scope{OrgID: "org"}, ResourceID: new("source"), ChannelIDs: []string{"a"}}
	a, err := NewAlert(in, nil)
	require.NoError(t, err)
	b, err := NewAlert(in, nil)
	require.NoError(t, err)
	require.NotEqual(t, a.ID(), b.ID())
	_, err = uuid.Parse(a.ID())
	require.NoError(t, err)
	require.True(t, a.Record().Enabled)
	require.Nil(t, a.Record().Description)
	require.False(t, a.IsScopeWide())
	in.ResourceID = nil
	b, err = NewAlert(in, new(false))
	require.NoError(t, err)
	require.True(t, b.IsScopeWide())
	require.False(t, b.Record().Enabled)
	for _, n := range []int{0, MaxChannelsPerAlert, MaxChannelsPerAlert + 1} {
		ids := make([]string, n)
		for i := range ids {
			ids[i] = fmt.Sprint(i)
		}
		in.ChannelIDs = ids
		_, err := NewAlert(in, nil)
		if n == MaxChannelsPerAlert {
			require.NoError(t, err)
		} else {
			require.Error(t, err)
		}
	}
}

func TestAlertRestoreMutationsAndChannelRules(t *testing.T) {
	now := time.Now()
	in := AlertRecord{ID: "id", ResourceID: new("old"), Name: "original", ChannelIDs: []string{"first"}, Condition: json.RawMessage(`[1]`), Enabled: true, UpdatedAt: now}
	a := RestoreAlert(&in)
	require.Equal(t, in, a.Record())
	in.ChannelIDs[0] = "mutated"
	returned := a.ChannelIDs()
	returned[0] = "mutated"
	require.Equal(t, []string{"first"}, a.ChannelIDs())
	a.Rename("new")
	a.Describe(new("description"))
	a.ChangeCondition(json.RawMessage(`{"days":5}`))
	a.Disable()
	require.NoError(t, a.ReplaceChannels([]string{"other", "third"}))
	want := a.Record()
	require.Equal(t, "new", want.Name)
	require.Equal(t, "description", *want.Description)
	require.JSONEq(t, `{"days":5}`, string(want.Condition))
	require.False(t, want.Enabled)
	for _, test := range []struct {
		ids []string
		msg string
	}{
		{nil, "At least one channel"}, {make([]string, MaxChannelsPerAlert+1), "at most 10 channels"}, {[]string{"other", "other"}, "only be attached"},
	} {
		require.ErrorContains(t, a.ReplaceChannels(test.ids), test.msg)
		require.Equal(t, want, a.Record())
	}
	require.NoError(t, a.AssertUnchangedSince(now))
	require.ErrorContains(t, a.AssertUnchangedSince(now.Add(time.Millisecond)), "changed while you were saving")
	b, err := a.CopyTo("destination", []string{"new-channel"})
	require.NoError(t, err)
	require.NotEqual(t, a.ID(), b.ID())
	require.Equal(t, "destination", *b.Record().ResourceID)
	require.Equal(t, []string{"new-channel"}, b.ChannelIDs())
	require.False(t, b.Record().Enabled)
	a.Enable()
	require.True(t, a.Record().Enabled)
}

package models

import "testing"

func TestWants_ConcreteEventPathsUsePatternMatching(t *testing.T) {
	for _, tc := range []struct {
		event, hook string
		want        bool
	}{{"/api/billing", "/api/*", true}, {"/api/billing", "/**", true}, {"/api/billing", "/web/*", false}, {"/", "/", true}} {
		hook := Restore(Record{SecretPath: tc.hook})
		if got := hook.Wants(EventChangeRequestModified, tc.event); got != tc.want {
			t.Errorf("event %s against hook %s = %v", tc.event, tc.hook, got)
		}
	}
}

func TestWants_AccessRequestPathsAreGlobsAndUseOverlap(t *testing.T) {
	for _, tc := range []struct {
		event, hook string
		want        bool
	}{
		{"/api/billing", "/api/*", true}, {"/api/*", "/api/billing", true}, {"/**", "/", true},
		{"/api/*", "/**", true}, {"/api/*", "/web/*", false}, {"/prod-a/*", "/prod-b/*", false},
		{"/api/*/private", "/api/*/public", true}, {"/production/api/*", "/prod", true},
	} {
		hook := Restore(Record{SecretPath: tc.hook})
		if got := hook.Wants(EventAccessRequestModified, tc.event); got != tc.want {
			t.Errorf("request %s against hook %s = %v", tc.event, tc.hook, got)
		}
	}
}

func TestWants_DisabledAndFilteredHooksSkipEvents(t *testing.T) {
	if Restore(Record{SecretPath: "/**", IsDisabled: true}).Wants(EventSecretModified, "/a") {
		t.Error("disabled hook wants event")
	}
	filtered := Restore(Record{SecretPath: "/**", FilteredEvents: []string{string(EventSecretRotationFailed)}})
	if filtered.Wants(EventSecretModified, "/a") || !filtered.Wants(EventSecretRotationFailed, "/a") {
		t.Error("filter not applied")
	}
}

func TestTestEventBody_SlackCarriesText(t *testing.T) {
	body, ok := Restore(Record{Type: TypeSlack}).TestEventBody(TestEventFields{}).(slackBody)
	if !ok || body.Text == "" {
		t.Fatalf("slack test body: %+v", body)
	}
}

func TestCheckURL_SlackRequiresSlackHost(t *testing.T) {
	if CheckURL(TypeSlack, "https://example.com/x") == nil {
		t.Error("accepted non-slack host")
	}
	if CheckURL(TypeSlack, "https://hooks.slack.com/services/x") != nil || CheckURL(TypeGeneral, "https://example.com") != nil {
		t.Error("rejected valid URL")
	}
}

func TestEventsFilter_DropsUnsubscribableNames(t *testing.T) {
	hook := Restore(Record{FilteredEvents: []string{"secrets.modified", "retired.event"}})
	if got := hook.EventsFilter(); len(got) != 1 || got[0] != EventSecretModified {
		t.Fatalf("EventsFilter = %v", got)
	}
}

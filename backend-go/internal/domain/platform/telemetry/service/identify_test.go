package service_test

import (
	"errors"
	"testing"

	"github.com/infisical/api/internal/domain/platform/telemetry/service"
)

func TestIdentifyUser_SetsPersonPropertiesOncePerDay(t *testing.T) {
	publisher := &fakePublisher{}
	svc, store := newService(publisher, service.Config{IsCloud: true}, "cloud")
	email, verified := "ada@acme.test", true

	svc.IdentifyUser(t.Context(), "ada@acme.test", service.UserProfile{Email: &email, IsEmailVerified: &verified})
	svc.IdentifyUser(t.Context(), "ada@acme.test", service.UserProfile{Email: &email})

	if len(publisher.persons) != 1 {
		t.Fatalf("identify calls = %d, want 1", len(publisher.persons))
	}
	person := publisher.persons[0]
	if person.distinctID != "ada@acme.test" || person.properties["email"] != email || person.properties["isEmailVerified"] != true {
		t.Errorf("person = %+v", person)
	}
	if _, sent := person.properties["username"]; sent {
		t.Error("an unset property was sent")
	}
	if !store.markers["telemetry-identify:ada@acme.test"] {
		t.Errorf("dedup marker not stored: %v", store.markers)
	}
}

func TestIdentifyUserNow_IgnoresTheDailyLimit(t *testing.T) {
	publisher := &fakePublisher{}
	svc, store := newService(publisher, service.Config{}, "cloud")

	svc.IdentifyUserNow(t.Context(), "ada", service.UserProfile{})
	svc.IdentifyUserNow(t.Context(), "ada", service.UserProfile{})

	if len(publisher.persons) != 2 || len(store.markers) != 0 {
		t.Errorf("identify calls = %d, markers = %v; want 2 calls and no marker", len(publisher.persons), store.markers)
	}
}

func TestIdentifyIdentity_DedupsPerAuthMethod(t *testing.T) {
	publisher := &fakePublisher{}
	svc, store := newService(publisher, service.Config{}, "cloud")

	svc.IdentifyIdentity(t.Context(), "id-1", "deployer", "universal-auth")
	svc.IdentifyIdentity(t.Context(), "id-1", "deployer", "universal-auth")
	svc.IdentifyIdentity(t.Context(), "id-1", "", "aws-auth")

	if len(publisher.persons) != 2 {
		t.Fatalf("identify calls = %d, want 2", len(publisher.persons))
	}
	first := publisher.persons[0]
	if first.distinctID != "identity-id-1" || first.properties["name"] != "[Machine Identity] deployer" ||
		first.properties["authMethod"] != "universal-auth" || first.properties["actorType"] != "identity" {
		t.Errorf("first identify = %+v", first)
	}
	if _, named := publisher.persons[1].properties["name"]; named {
		t.Error("a nameless identity was sent a name")
	}
	if !store.markers["telemetry-identify-identity:id-1-universal-auth"] || !store.markers["telemetry-identify-identity:id-1-aws-auth"] {
		t.Errorf("dedup markers = %v", store.markers)
	}
}

func TestIdentify_RedisDownStillIdentifiesOncePerProcess(t *testing.T) {
	publisher := &fakePublisher{}
	svc, store := newService(publisher, service.Config{}, "cloud")
	store.err = errors.New("redis down")

	svc.IdentifyUser(t.Context(), "ada", service.UserProfile{})
	svc.IdentifyUser(t.Context(), "ada", service.UserProfile{})
	svc.IdentifyIdentity(t.Context(), "id-1", "", "universal-auth")
	svc.IdentifyIdentity(t.Context(), "id-1", "", "universal-auth")

	if len(publisher.persons) != 2 {
		t.Errorf("identify calls = %d, want one per actor", len(publisher.persons))
	}
}

func TestIdentify_TelemetryDisabledTouchesNothing(t *testing.T) {
	svc, store := newService(nil, service.Config{}, "cloud")

	svc.IdentifyUser(t.Context(), "ada", service.UserProfile{})
	svc.IdentifyIdentity(t.Context(), "id-1", "", "universal-auth")

	if len(store.markers) != 0 {
		t.Errorf("markers = %v, want none", store.markers)
	}
}

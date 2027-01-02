package models

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

func testStack(t *testing.T) *Stack {
	t.Helper()
	s, err := NewStack(NewStackInput{ProjectID: "9f1c1a52-0000-4000-8000-000000000001", Name: "default", Now: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func strPtr(s string) *string { return &s }

func wantErr(t *testing.T, err error, contains string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), contains) {
		t.Fatalf("err = %v, want one containing %q", err, contains)
	}
}

func configureDir(t *testing.T, s *Stack, dir string) {
	t.Helper()
	if err := s.Configure(SettingsChange{WorkingDir: &dir}, SourceChange{}); err != nil {
		t.Fatal(err)
	}
}

func setPaths(t *testing.T, s *Stack, paths ...string) {
	t.Helper()
	if paths == nil {
		paths = []string{}
	}
	if err := s.SetSource(SourceChange{TriggerPaths: &paths}); err != nil {
		t.Fatal(err)
	}
}

func fiftyPaths() []string {
	paths := make([]string, 50)
	for i := range paths {
		paths[i] = fmt.Sprintf("modules/%d", i)
	}
	return paths
}

func TestStackConfigure_RefusesUnsafeCustomImageAndKeepsSettings(t *testing.T) {
	for _, image := range []string{"--privileged", "-v=/:/host", "alpine --privileged", "alpine;id", "$(id)"} {
		t.Run(image, func(t *testing.T) {
			s := testStack(t)
			before := s.ExecutionSettings()
			engine, command, img := EngineCustom, strPtr("make plan"), strPtr(image)
			err := s.Configure(SettingsChange{Engine: &engine, CustomImage: &img, CustomCommand: &command}, SourceChange{})
			wantErr(t, err, "is not a container image reference")
			if got := s.ExecutionSettings(); fmt.Sprint(got) != fmt.Sprint(before) {
				t.Fatalf("settings changed: %+v", got)
			}
		})
	}
}

func TestStackConfigure_SwitchingEngineTakesItsDefaultVersion(t *testing.T) {
	s := testStack(t)
	tofuVersion := s.ExecutionSettings().EngineVersion
	engine := EngineTerraform
	if err := s.Configure(SettingsChange{Engine: &engine}, SourceChange{}); err != nil {
		t.Fatal(err)
	}
	got := s.ExecutionSettings()
	if got.Engine != EngineTerraform || !regexp.MustCompile(`^\d+\.\d+\.\d+$`).MatchString(got.EngineVersion) ||
		got.EngineVersion == tofuVersion {
		t.Fatalf("settings = %+v", got)
	}
}

func TestStackConfigure_RefusesEngineVersions(t *testing.T) {
	for _, v := range []string{"latest", "1.10", "1.10.6; rm -rf /", "../1.0.0"} {
		s := testStack(t)
		wantErr(t, s.Configure(SettingsChange{EngineVersion: &v}, SourceChange{}), "is not a version number")
	}
}

func TestStackConfigure_RefusesClimbingWorkingDirectory(t *testing.T) {
	dir := "envs/../../etc"
	wantErr(t, testStack(t).Configure(SettingsChange{WorkingDir: &dir}, SourceChange{}), "cannot contain '..'")
}

func assertPaths(t *testing.T, s *Stack, want ...string) {
	t.Helper()
	if got := s.Record().TriggerPaths; !slices.Equal(got, want) {
		t.Fatalf("trigger paths = %q, want %q", got, want)
	}
}

func TestStackWatchedPaths(t *testing.T) {
	t.Run("watches its working directory once given one", func(t *testing.T) {
		s := testStack(t)
		configureDir(t, s, "envs/prod")
		assertPaths(t, s, "envs/prod")
		if !s.Watches([]string{"envs/prod/main.tf"}) || s.Watches([]string{"envs/staging/main.tf"}) {
			t.Fatal("wrong paths watched")
		}
	})
	t.Run("keeps running on any change when asked with a working directory", func(t *testing.T) {
		s := testStack(t)
		configureDir(t, s, "envs/prod")
		setPaths(t, s)
		if !s.WatchesEverything() {
			t.Fatal("not watching everything")
		}
	})
	t.Run("a stack that runs on any change stays that way when its directory moves", func(t *testing.T) {
		s := testStack(t)
		configureDir(t, s, "envs/prod")
		setPaths(t, s)
		configureDir(t, s, "envs/production")
		if !s.WatchesEverything() {
			t.Fatal("not watching everything")
		}
	})
	for _, paths := range [][]string{{"modules"}, {"modules/"}, {"/modules/**"}, {"envs/prod/", "modules"}} {
		t.Run(fmt.Sprintf("adds the working directory to %q", paths), func(t *testing.T) {
			s := testStack(t)
			configureDir(t, s, "envs/prod")
			setPaths(t, s, paths...)
			assertPaths(t, s, "envs/prod", "modules")
		})
	}
	t.Run("stops watching an old directory stored with a trailing slash", func(t *testing.T) {
		rec := testStack(t).Record()
		rec.WorkingDir, rec.TriggerPaths = "envs/prod", []string{"envs/prod/", "modules"}
		s := RestoreStack(rec)
		configureDir(t, s, "envs/production")
		assertPaths(t, s, "envs/production", "modules")
	})
	t.Run("watches the new working directory instead of the old one", func(t *testing.T) {
		s := testStack(t)
		configureDir(t, s, "envs/prod")
		setPaths(t, s, "modules")
		configureDir(t, s, "envs/production")
		assertPaths(t, s, "envs/production", "modules")
	})
	t.Run("runs on any change when the directory was all it watched and moves to the root", func(t *testing.T) {
		s := testStack(t)
		configureDir(t, s, "envs/prod")
		configureDir(t, s, "")
		if !s.WatchesEverything() {
			t.Fatal("not watching everything")
		}
	})
	t.Run("watches only the given paths at the repository root", func(t *testing.T) {
		s := testStack(t)
		setPaths(t, s, "modules")
		assertPaths(t, s, "modules")
	})
	t.Run("keeps its settings when the directory does not fit beside the watched paths", func(t *testing.T) {
		s := testStack(t)
		setPaths(t, s, fiftyPaths()...)
		dir := "envs/prod"
		wantErr(t, s.Configure(SettingsChange{WorkingDir: &dir}, SourceChange{}), "At most 50 trigger paths")
		if s.ExecutionSettings().WorkingDir != "" || len(s.Record().TriggerPaths) != 50 {
			t.Fatal("a refused change was kept")
		}
	})
	t.Run("takes paths saved with a new working directory in place of the ones it had", func(t *testing.T) {
		s := testStack(t)
		setPaths(t, s, fiftyPaths()...)
		dir, paths := "envs/prod", []string{"modules"}
		if err := s.Configure(SettingsChange{WorkingDir: &dir}, SourceChange{TriggerPaths: &paths}); err != nil {
			t.Fatal(err)
		}
		assertPaths(t, s, "envs/prod", "modules")
	})
	t.Run("runs on any change when that is saved with its first working directory", func(t *testing.T) {
		s := testStack(t)
		dir, paths := "envs/prod", []string{}
		if err := s.Configure(SettingsChange{WorkingDir: &dir}, SourceChange{TriggerPaths: &paths}); err != nil {
			t.Fatal(err)
		}
		if !s.WatchesEverything() {
			t.Fatal("not watching everything")
		}
	})
	t.Run("watches a directory written from the current directory by its path from the root", func(t *testing.T) {
		s := testStack(t)
		configureDir(t, s, "./envs/prod")
		if !s.Watches([]string{"envs/prod/main.tf"}) || s.Watches([]string{"envs/staging/main.tf"}) {
			t.Fatal("wrong paths watched")
		}
	})
	t.Run("runs on any change when its directory is the root written as a dot", func(t *testing.T) {
		s := testStack(t)
		configureDir(t, s, ".")
		if !s.WatchesEverything() {
			t.Fatal("not watching everything")
		}
	})
}

func TestStackLocks(t *testing.T) {
	now := time.Now()
	s := testStack(t)
	if err := s.LockByUser("user-1", "maintenance", now); err != nil {
		t.Fatal(err)
	}
	if err := s.LockForRun("run-1", now); err == nil {
		t.Fatal("a run took a stack a user holds")
	}
	if err := s.UnlockByUser("user-2"); err == nil {
		t.Fatal("another user released the lock")
	}
	if s.Lock() == nil {
		t.Fatal("a refused unlock released the lock")
	}
	if err := s.UnlockByUser("user-1"); err != nil {
		t.Fatal(err)
	}
	if err := s.LockForRun("run-1", now); err != nil {
		t.Fatal(err)
	}
	if err := s.AssertHeldByRun("run-2"); err == nil {
		t.Fatal("another run holds the lock")
	}
	if err := s.AssertDeletable(); err == nil {
		t.Fatal("a locked stack is deletable")
	}
	ended, err := s.ForceUnlock()
	if err != nil || ended == nil || *ended != "run-1" || s.Lock() != nil {
		t.Fatalf("force unlock: ended %v, err %v", ended, err)
	}
}

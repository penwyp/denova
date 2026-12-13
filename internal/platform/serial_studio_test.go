package platform

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestSerialStudioDryRunInstallReuseAndBusy(t *testing.T) {
	m, projectID := testManager(t)
	before, err := m.InstallState()
	if err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"", "1.x", "999.0.0"} {
		if plan, err := m.PlanSerialStudio(invalid); err == nil || plan.Action != "conflict" {
			t.Fatalf("accepted unsupported version %q: %+v", invalid, plan)
		}
	}
	plan, err := m.PlanSerialStudio("1.2.0")
	if err != nil || plan.Action != "install" || plan.Installed != "" {
		t.Fatalf("new install plan: %+v %v", plan, err)
	}
	if state, err := m.InstallState(); err != nil || state != before || len(m.candidates) != 0 {
		t.Fatalf("dry run changed install state: %v", err)
	}
	id, grants, err := m.SerialStudioCandidate(plan.Version)
	if err != nil {
		t.Fatal(err)
	}
	defer m.DiscardCandidate(id)
	slices.Sort(grants)
	want := []string{"assets.read", "assets.write", "library.read", "library.write", "project.content.read", "project.content.write"}
	if !slices.Equal(grants, want) {
		t.Fatalf("unexpected fresh grants: %v", grants)
	}
	release, err := m.Install(id, grants)
	if err != nil || release.Manifest.ID != SerialStudioID || release.Manifest.Version != plan.Version {
		t.Fatalf("unexpected installation: %+v %v", release.Ref, err)
	}
	installed, err := m.InstallState()
	if err != nil {
		t.Fatal(err)
	}
	reuse, err := m.PlanSerialStudio(plan.Version)
	if err != nil || reuse.Action != "reuse" || reuse.Installed != plan.Version {
		t.Fatalf("cannot reuse installed bytes: %+v %v", reuse, err)
	}
	if _, _, err := m.SerialStudioCandidate(plan.Version); err == nil {
		t.Fatal("reserved duplicate candidate for stale plan")
	}
	run, err := m.ActivatePlugin(t.Context(), ActivatePlugin{
		PluginID: SerialStudioID, ReleaseID: release.Digest, Scope: Scope{Kind: "project", ProjectID: projectID},
		OpenOptions: OpenOptions{ParentOrigin: "http://127.0.0.1:15173"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if busy, err := m.PlanSerialStudio(plan.Version); err == nil || busy.Action != "busy" {
		t.Fatalf("ignored active editor: %+v %v", busy, err)
	}
	if err := m.Stop(t.Context(), run.ID); err != nil {
		t.Fatal(err)
	}
	if state, err := m.InstallState(); err != nil || state != installed {
		t.Fatalf("replay changed installation: %v", err)
	}
}

func TestSerialStudioRefusesUnknownAndChangedReleases(t *testing.T) {
	for _, mode := range []string{"older fork", "same version", "newer", "tampered", "disabled", "removed", "altered manifest"} {
		t.Run(mode, func(t *testing.T) {
			m, _ := testManager(t)
			source, err := bundledSerialStudio()
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "older fork", "newer":
				if mode == "older fork" {
					source.Manifest.Version = "1.1.0"
				} else {
					source.Manifest.Version = "999.0.0"
				}
				source.files[Plugin.manifestFile()], err = json.Marshal(source.Manifest)
				if err != nil {
					t.Fatal(err)
				}
			case "same version":
				source.files["index.html"] = []byte("<title>Custom</title>")
			}
			candidate, err := m.freeze(Plugin, source.files)
			if err != nil {
				t.Fatal(err)
			}
			release := testInstall(t, m, candidate)
			switch mode {
			case "tampered":
				if err := os.WriteFile(filepath.Join(m.releasePath(release.Ref), "studio.css"), []byte("/* User changes */"), 0600); err != nil {
					t.Fatal(err)
				}
			case "disabled", "removed", "altered manifest":
				_, item, err := m.currentPackage(Plugin, SerialStudioID)
				if err != nil {
					t.Fatal(err)
				}
				item.Enabled = mode != "disabled"
				item.Removed = mode == "removed"
				if mode == "altered manifest" {
					item.Releases[0].Manifest.Name.English = "Local changes"
				}
				if err := m.saveInstalled(Plugin, item); err != nil {
					t.Fatal(err)
				}
			}
			before, err := m.InstallState()
			if err != nil {
				t.Fatal(err)
			}
			if plan, err := m.PlanSerialStudio("1.2.0"); err == nil || plan.Action != "conflict" {
				t.Fatalf("unsafe plan: %+v %v", plan, err)
			}
			if _, _, err := m.SerialStudioCandidate("1.2.0"); err == nil {
				t.Fatal("created candidate for conflicting package")
			}
			if after, err := m.InstallState(); err != nil || after != before {
				t.Fatalf("changed prior installation: %v", err)
			}
		})
	}
}

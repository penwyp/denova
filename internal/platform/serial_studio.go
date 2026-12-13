package platform

import (
	"os"
	"reflect"
	"slices"

	"denova"
	"denova/internal/platform/assets"
	"denova/internal/portablepath"
	"denova/plugins/serial-studio"
	"github.com/Masterminds/semver/v3"
)

const SerialStudioID = "penwyp.serial-studio"

// SerialStudioPlan identifies the shipped version and the action relative to
// the installation observed before this call. Conflicts never change grants.
type SerialStudioPlan struct {
	Version   string `json:"version"`
	Installed string `json:"installed"`
	Action    string `json:"action"`
}

// Full platform digests of previously distributed packages, including SDK and
// license. An ID and version alone cannot distinguish an author's local fork.
var previousStudioReleases = map[string]string{
	"1.0.0": "885e6abfebd335ecc8c6c7ef0fc7652e261b8ba949a587db4688cedcc4a51d79",
	"1.1.0": "ebe9f9337e874d6b3e912da3552a4427c849140f5a43b9ba616aacca3e990e18",
	"1.2.0": "c64c0a8cbf4dd41bab53efb81fb9bbfbbcffb0ac7eb4b6a8cbd940c4876b16e4",
}

func bundledSerialStudio() (Candidate, error) {
	files, err := readArchiveFiles(serialstudio.Files(), []string{"."}, MaxFileBytes)
	if err != nil {
		return Candidate{}, err
	}
	files["client.mjs"], err = assets.Files().ReadFile("sdk/client.mjs")
	if err != nil {
		return Candidate{}, err
	}
	files["LICENSE"] = []byte(denova.License())
	return checkPackage(Plugin, files)
}

// PlanSerialStudio resolves a minimum version against the embedded extension.
// It neither reserves preview slots nor changes installations or active views.
func (m *Manager) PlanSerialStudio(requiredVersion string) (SerialStudioPlan, error) {
	resolution, err := m.resolveSerialStudio(requiredVersion)
	return resolution.SerialStudioPlan, err
}

// SerialStudioCandidate repeats the preflight and freezes only host-owned code.
// The caller must use the application's resource installation workflow, then
// DiscardCandidate even on failure. An optional model grant is never added.
func (m *Manager) SerialStudioCandidate(requiredVersion string) (candidateID string, grants []string, err error) {
	resolution, err := m.resolveSerialStudio(requiredVersion)
	if err != nil {
		return "", nil, err
	}
	if resolution.Action != "install" && resolution.Action != "upgrade" {
		return "", nil, failure("DOCUMENT_CONFLICT", "Serial Studio installation changed during import")
	}
	candidate, err := m.freeze(Plugin, resolution.files)
	if err != nil {
		return "", nil, err
	}
	return candidate.ID, resolution.grants, nil
}

type studioResolution struct {
	SerialStudioPlan
	files  map[string][]byte
	grants []string
}

func (m *Manager) resolveSerialStudio(requiredVersion string) (studioResolution, error) {
	plan := studioResolution{SerialStudioPlan: SerialStudioPlan{Action: "conflict"}}
	candidate, err := bundledSerialStudio()
	if err != nil {
		return plan, err
	}
	plan.Version = candidate.Manifest.Version
	minimum, err := semver.StrictNewVersion(requiredVersion)
	if err != nil {
		return plan, failure("INVALID_ARGUMENT", "Invalid Serial Studio version")
	}
	version, err := semver.StrictNewVersion(plan.Version)
	if err != nil || candidate.Manifest.ID != SerialStudioID || version.LessThan(minimum) {
		return plan, failure("API_INCOMPATIBLE", "This host cannot provide the required Serial Studio version")
	}

	m.runtimeMu.Lock()
	defer m.runtimeMu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	const base = "plugins/" + SerialStudioID
	if err := portablepath.CheckPath(m.root, base+"/installed.json"); err != nil {
		return plan, err
	}
	plugins, err := m.List(Plugin)
	if err != nil {
		return plan, err
	}
	grants := slices.Clone(candidate.Manifest.Permissions.Required)
	action := "install"
	for _, item := range plugins {
		if item.ID != SerialStudioID {
			continue
		}
		if item.Problem != nil || item.Removed || !item.Enabled {
			return plan, failure("DOCUMENT_CONFLICT", "Serial Studio is disabled, removed or unavailable")
		}
		i := slices.IndexFunc(item.Releases, func(r Release) bool { return r.Ref.ReleaseID == item.CurrentRelease })
		if i < 0 {
			return plan, failure("DOCUMENT_CONFLICT", "Serial Studio release is missing")
		}
		current := item.Releases[i]
		plan.Installed = current.Manifest.Version
		installed, err := semver.StrictNewVersion(plan.Installed)
		if err != nil || current.Ref.Package != (PackageRef{Kind: Plugin, ID: SerialStudioID}) ||
			current.Digest != item.CurrentRelease || !slices.Equal(current.Grants, item.Grants) {
			return plan, failure("DOCUMENT_CONFLICT", "Inconsistent Serial Studio installation")
		}
		if current.Digest == candidate.Digest {
			action = "reuse"
		} else if installed.LessThan(version) && item.Source == nil && current.Digest != "" && previousStudioReleases[plan.Installed] == current.Digest {
			action = "upgrade"
		} else {
			return plan, failure("DOCUMENT_CONFLICT", "Serial Studio is newer, independently managed or locally customized")
		}
		if _, err := validateGrants(current.Manifest, current.Grants); err != nil {
			return plan, err
		}
		if err := m.verifySerialStudio(current); err != nil {
			return plan, err
		}
		if slices.Contains(current.Grants, "agents.run") {
			grants = append(grants, "agents.run")
		}
		break
	}
	for _, runtime := range m.runtimes {
		if runtime.uses(Plugin, SerialStudioID) {
			plan.Action = "busy"
			return plan, failure("DOCUMENT_CONFLICT", "Close the running Serial Studio instance before importing")
		}
	}
	if action != "reuse" {
		// Publication reuses an existing content-addressed directory. A stale
		// or edited copy at that path must not become executable by accident.
		ref := ReleaseRef{Package: PackageRef{Kind: Plugin, ID: SerialStudioID}, ReleaseID: candidate.Digest}
		if _, err := os.Lstat(m.releasePath(ref)); err == nil {
			if err := m.verifySerialStudio(Release{Ref: ref, Manifest: candidate.Manifest, Digest: candidate.Digest}); err != nil {
				return plan, err
			}
		} else if !os.IsNotExist(err) {
			return plan, err
		} else if err := portablepath.CheckPath(m.root, base+"/releases/"+candidate.Digest); err != nil {
			return plan, err
		}
		plan.files, plan.grants = candidate.files, grants
	}
	plan.Action = action
	return plan, nil
}

// Check both the release tree and the manifest persisted in installed.json.
// Both participate in runtime activation and must match the trusted bytes.
func (m *Manager) verifySerialStudio(release Release) error {
	if err := portablepath.CheckPath(m.root, "plugins/"+SerialStudioID+"/releases/"+release.Digest); err != nil {
		return err
	}
	root, err := os.OpenRoot(m.releasePath(release.Ref))
	if err != nil {
		return err
	}
	defer root.Close()
	files, err := readArchiveFiles(root.FS(), []string{"."}, MaxFileBytes)
	if err != nil {
		return err
	}
	checked, err := checkPackage(Plugin, files)
	if err != nil || checked.Digest != release.Digest || !reflect.DeepEqual(checked.Manifest, release.Manifest) {
		return failure("DOCUMENT_CONFLICT", "Serial Studio files or manifest changed since installation")
	}
	return nil
}

package platform

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

type manuscriptRouteHost struct {
	*resourceTestHost
	requested string
}

func (host *manuscriptRouteHost) ReadProjectManuscript(_ context.Context, projectID string) (ProjectManuscript, error) {
	host.requested = projectID
	return ProjectManuscript{Structure: "volumes", Paths: []string{"chapters/v00001-Home/ch00001-One.md"}}, nil
}

func TestProjectManuscriptRouteAuthority(t *testing.T) {
	const route = "/project-content/manuscript"
	for _, tc := range []struct {
		name, method, project, permission, directory string
		status                                       int
	}{
		{"bound project", "GET", "bound", "project.content.read", "chapters", 200},
		{"no project", "GET", "", "project.content.read", "chapters", 409},
		{"no read permission", "GET", "bound", "project.content.write", "chapters", 403},
		{"unrelated root", "GET", "bound", "project.content.read", "notes", 403},
		{"not writable", "PUT", "bound", "project.content.write", "chapters", 404},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &manuscriptRouteHost{resourceTestHost: &resourceTestHost{}}
			service := &ResourceService{host: host}
			caller := &activation{grants: []string{tc.permission}}
			caller.context.Scope.ProjectID = tc.project
			caller.release.Manifest.ProjectContent = []string{tc.directory}
			req := httptest.NewRequest(tc.method, route+"?projectId=foreign&path=notes", nil)
			rec := httptest.NewRecorder()
			service.ServeHTTP(rec, req, nil, caller, route)
			if rec.Code != tc.status {
				t.Fatalf("status %d, body %s", rec.Code, rec.Body)
			}
			if tc.status != http.StatusOK {
				if host.requested != "" {
					t.Fatalf("unauthorized request reached host %q", host.requested)
				}
				return
			}
			var result ProjectManuscript
			if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || host.requested != "bound" || result.Structure != "volumes" || !slices.Equal(result.Paths, []string{"chapters/v00001-Home/ch00001-One.md"}) {
				t.Fatalf("project %q, result %+v, error %v", host.requested, result, err)
			}
		})
	}
}

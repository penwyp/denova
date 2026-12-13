package platform

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"denova/internal/book"
	"denova/internal/platform"
	"denova/internal/portablepath"
	"denova/internal/project"
	workspacefs "denova/internal/workspace/fs"
)

// ReadProjectManuscript uses the same preset inference and reading order as
// Writing. It never opens chapter bodies or exposes the hidden preset file.
func (host Resources) ReadProjectManuscript(ctx context.Context, projectID string) (platform.ProjectManuscript, error) {
	operation, err := host.host.AcquireProject(ctx, projectID)
	if err != nil {
		return platform.ProjectManuscript{}, err
	}
	defer operation.Release()
	layout := operation.Layout()
	if layout.Type != project.TypeBook || layout.ProjectID != projectID || portablepath.CheckDirectory(layout.ContentRoot) != nil {
		return platform.ProjectManuscript{}, &platform.Error{Code: "PERMISSION_DENIED", MessageKey: "platform.errors.PERMISSION_DENIED", Diagnostic: "Manuscript access requires the bound Book Project"}
	}
	files, err := workspacefs.ForWorkspaceAt(layout.ContentRoot, layout.StoreRoot)
	if err != nil {
		return platform.ProjectManuscript{}, err
	}
	var result platform.ProjectManuscript
	err = files.WithReadLock(operation.Context(), func() error {
		// The native tree skips hidden entries. Also fence its root and
		// metadata against symlinks before reading the native preset.
		if err := portablepath.PreflightTree(filepath.Join(layout.ContentRoot, "chapters")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return &platform.Error{Code: "PERMISSION_DENIED", MessageKey: "platform.errors.PERMISSION_DENIED", Diagnostic: "Manuscript requires a portable directory without symbolic links"}
		}
		structure, err := book.ReadChapterStructure(layout.ContentRoot)
		if err != nil {
			return &platform.Error{Code: "INVALID_ARGUMENT", MessageKey: "platform.errors.INVALID_ARGUMENT", Diagnostic: "Invalid manuscript structure"}
		}
		nodes, err := book.NewService(layout.ContentRoot).ManuscriptTree()
		if err != nil {
			return &platform.Error{Code: "INVALID_ARGUMENT", MessageKey: "platform.errors.INVALID_ARGUMENT", Diagnostic: "Cannot read manuscript tree"}
		}
		result = platform.ProjectManuscript{Structure: string(structure), Paths: []string{}}
		var collect func([]book.ManuscriptNode)
		collect = func(nodes []book.ManuscriptNode) {
			for _, node := range nodes {
				if node.Directory {
					collect(node.Children)
				} else {
					result.Paths = append(result.Paths, node.Path)
				}
			}
		}
		collect(nodes)
		return operation.Context().Err()
	})
	if err != nil {
		return platform.ProjectManuscript{}, err
	}
	return result, nil
}

// Package denova provides the license shipped with first-party extensions.
package denova

import _ "embed"

//go:embed LICENSE
var license string

// License returns the repository license verbatim, matching exported packages.
func License() string { return license }

package lore

import "fmt"

// LibraryVisibility counts records before filters and pagination. A source is
// evidence of an import, not an approval state. Disabled identities, metadata
// and bodies must stay out of all model-facing search and discovery results.
type LibraryVisibility struct {
	Stored, Enabled, Disabled, DisabledWithSource, Characters int
}

func (c Collection) visibility() LibraryVisibility {
	v := LibraryVisibility{Stored: len(c.Items)}
	for i := range c.Items {
		item := &c.Items[i]
		if item.Type == "character" {
			v.Characters++
		}
		if !item.Enabled {
			v.Disabled++
			if item.Provenance != nil {
				v.DisabledWithSource++
			}
		}
	}
	v.Enabled = v.Stored - v.Disabled
	return v
}

// Markdown reports library scope without inferring why an item is disabled.
func (v LibraryVisibility) Markdown() string {
	s := fmt.Sprintf("library_stored: %d (characters: %d, other: %d)\nlibrary_enabled: %d\nlibrary_disabled: %d\ndisabled_with_source: %d", v.Stored, v.Characters, v.Stored-v.Characters, v.Enabled, v.Disabled, v.DisabledWithSource)
	if v.Disabled > 0 {
		s += "\nThe library is not empty. Disabled items may include imports awaiting review. Their contents are excluded. Do not read the backing JSON or assume canon. Use the manuscript and available references. Enabling items requires author approval."
	}
	return s
}

// QueryOptions selects either exact identities or a filtered search. Exact
// identities cannot be combined with search filters; their order is retained.
type QueryOptions struct {
	IDs   []string
	Names []string
	IndexOptions
}

// QueryResult is one page of enabled items. Missing reports unresolved exact
// identities across the request, never items waiting on a subsequent page.
// Groups contains only the reading guides explicitly selected by the caller.
type QueryResult struct {
	Visibility LibraryVisibility
	Items      []Item
	Missing    []string
	Groups     []IndexGroup
	Total      int
	NextOffset *int
}

func (s *Store) Query(options QueryOptions) (QueryResult, error) {
	result := QueryResult{}
	exact := len(options.IDs) > 0 || len(options.Names) > 0
	if len(options.IDs) > 0 && len(options.Names) > 0 {
		return result, fmt.Errorf("provide either ids or names, not both")
	}
	if exact && (len(options.GroupNames) > 0 || len(options.Keywords) > 0 || len(options.Types) > 0 || len(options.LoadModes) > 0 || options.Match != "") {
		return result, fmt.Errorf("exact ids or names cannot be combined with search filters")
	}
	if options.Offset < 0 || options.Limit < 0 {
		return result, fmt.Errorf("offset and limit must not be negative")
	}
	collection, err := s.loadOrCreate()
	if err != nil {
		return result, err
	}
	result.Visibility = collection.visibility()
	items, groups, err := collection.indexQueryItems(options.IndexOptions)
	if err != nil {
		return result, err
	}
	if exact {
		var read ReadResult
		if len(options.Names) > 0 {
			read, err = readManyNames(items, options.Names)
		} else {
			read, err = readManyIDs(items, options.IDs)
		}
		if err != nil {
			return result, err
		}
		result.Missing = read.Missing
		result.Total = len(read.Items)
		start := min(options.Offset, result.Total)
		end := start + min(normalizeLoreIndexLimit(options.Limit), result.Total-start)
		result.Items = read.Items[start:end]
	} else {
		options.Paginate = true
		entries, total, _ := filterLoreIndexEntries(items, options.IndexOptions)
		result.Total, result.Groups = total, groups
		for _, entry := range entries {
			result.Items = append(result.Items, entry.Item)
		}
	}
	if next := options.Offset + len(result.Items); next < result.Total {
		result.NextOffset = &next
	}
	return result, nil
}

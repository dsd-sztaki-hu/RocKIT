# ROHub crosswalk handoff

Agreed implementation direction from the discussion on 2026-11-23.
This document describes future work. The ROHub crosswalks and reverse Sync
described below still need implementation.

## Intended result

Export an ARP-profile RO-Crate to ROHub with its supported metadata expressed
using Schema.org properties. A crate already using Schema.org should preserve
its properties, values, types, repeated values, and linked entities.

The user agreed to start with conversion of the metadata inside the exported
ZIP. Verify what ROHub preserves and returns before extending Update or Sync
to arbitrary annotations.

Create two selectable crosswalks with proposed names and IDs:

| Name | Proposed ID | Source |
| --- | --- | --- |
| ARP - ROHub | arp-rohub | ARP profile metadata |
| Schema.org - ROHub | schema-org-rohub | Schema.org metadata |

Use the existing crosswalk registry and export-record selection conventions.
Save the selected crosswalk with the individual export so later operations
can reuse it.

## Existing crosswalks and their actual roles

The four current bundled crosswalks live in
`theia-extensions/data-repository-manager/src/browser/crosswalks/`:

- `arp-dataverse-crosswalk.json`
- `arp-zenodo-crosswalk.json`
- `schema-org-dataverse-crosswalk.json`
- `schema-org-zenodo-crosswalk.json`

They produce repository API metadata from their respective source vocabularies.
Their reviewed correspondences are reusable input for the ROHub conversion.
They are not a complete ARP-to-Schema.org graph converter.

The source file
`theia-extensions/data-repository-manager/src/browser/metadata-crosswalks/sources/arp-to-canonical.json`
describes ARP fields in a common RO-Crate representation. Many canonical
properties retain Dataverse/ARP vocabulary IRIs. Here, canonical does not mean
that every property becomes Schema.org.

The other mapping source files and generator are in that same
`metadata-crosswalks/` directory. Register new bundled documents through
`theia-extensions/data-repository-manager/src/browser/bundled-crosswalks.ts`.
Follow the existing generation workflow for any new generated crosswalks.

## First implementation

1. Read the saved crate and the crosswalk selected for this export.
2. Collect local payload files from the source crate.
3. Transform a copy of its metadata graph. Resolve properties through the actual
   JSON-LD context and preserve which entity owns each value.
4. Apply approved ARP-to-Schema.org conversions, including structural changes
   where the existing mappings require them. For example, an ARP linked Keyword
   entity's keywordValue can become Schema.org keywords text.
5. Preserve remaining properties under their original vocabulary IRIs.
   An unmatched property should survive export rather than receive a guessed
   Schema.org equivalent.
6. Package the transformed copy as `ro-crate-metadata.json` inside the ZIP,
   keeping payload paths and entity references consistent.
7. Upload through the current ZIP import flow and verify the imported result.

The workspace source metadata should retain its original profile structure.
Use compact property/type names with appropriate context definitions where
possible. Full IRIs and context aliases must also be handled.

Do not assume that pairs of property names are sufficient. Compound entities,
roles, value types, units, cardinality, and ownership can require transformations.
Reuse the prior reviewed exclusions and direction restrictions. A forward
conversion does not automatically establish a valid reverse conversion.

## Current ROHub implementation

- `src/rohub-create-operation.js` reads the crate, collects files, creates
  `uploadCrate`, rewrites packaged file IDs, and submits a ZIP import job.
- `src/rohub-zip-package.js` writes the supplied metadata copy into the ZIP.
- `src/rohub-metadata.js` expands JSON-LD and reads a projection of supported
  native fields. It does not convert the entire graph.
- Native title, description, research areas, and keywords receive explicit
  setup after import. Keep those working while adding metadata conversion.
- `src/rohub-update-operation.js` handles supported native metadata and file
  additions, changes, and deletions on the existing Research Object.
- `src/rohub-metadata-update.js` resolves existing authors and updates supported
  native metadata. Missing/ambiguous authors are skipped with a completion
  warning. Unmappable licences are skipped silently.
- File baselines use SHA-256 in the individual export record's
  `rohubFileState`. Other providers use MD5. Keep this distinction.
- Remote-to-local Sync and arbitrary annotation updates are future work.

## Verification that must guide the next stage

ROHub imports the ZIP into its own storage model and generates its own
RO-Crate. Do not assume downloading that generated crate returns the original
uploaded document unchanged.

Use a small fixture containing a root scalar, repeated keywords, a linked
author and affiliation, a cited article/issue/volume chain, and an unmapped
ARP property. Check the following through the actual import/export cycle:

- The properties, values, types, and relationships survive ZIP import.
- The generated RO-Crate contains the imported annotations.
- Local entity IDs can be associated with the corresponding remote entities.
- Native fields agree with imported annotations where both describe the same
  information.
- Supported reverse conversions rebuild equivalent ARP metadata.

The original uploaded metadata, if separately retrievable, could restore the
exported state. It would not by itself include later edits made in ROHub.
Sync should use the current server metadata once its behavior is verified.

Do not promise an identical JSON round trip. Flattening linked ARP entities
can discard their original IDs or extra attributes. Preserve information where
possible and make any unavoidable loss explicit.

## Later annotation updates and Sync

ROHub's documented SDK supports annotation bodies in JSON-LD or Turtle and
individual RDF triples. This suggests a path for arbitrary metadata, but the
full linked-graph round trip has not yet been tested in this task.

An additional annotation-tracking file is not required for the first transformed
ZIP export. Revisit tracking when implementing selective annotation replacement
and deletion, especially to preserve metadata added independently in ROHub.
The crosswalk ID alone identifies conversion rules, not ownership of remote
annotations.

The user currently prioritizes a working transformed export and the existing
basic updates. Expand reverse Sync after checking what ROHub actually returns.

## Checks

Run `yarn test` and `yarn build` in this plugin directory. If modifying the shared
crosswalks, also run their generation and validation checks and the relevant
registry/mapping tests in `theia-extensions/data-repository-manager`.

API reference:
https://reliance-eosc.github.io/ROHUB-API_documentation/html/rohub.ResearchObject.html

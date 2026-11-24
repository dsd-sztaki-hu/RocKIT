# ROHub crosswalk handoff

Agreed implementation direction from the discussion on 2026-11-23.
Forward export and reverse projection of ROHub's supported native fields are
implemented. Selective annotation replacement remains future work.

## Intended result

Export an ARP-profile RO-Crate to ROHub with its supported metadata expressed
using Schema.org properties. A crate already using Schema.org should preserve
its properties, values, types, repeated values, and linked entities.

The crosswalk generates JSON-LD from the source metadata and places it in the
RO-Crate ZIP before import. ROHub's importer creates the annotations. Earlier
attempts to POST the same graph after import returned HTTP 500 and 400; the ZIP
import consistently created the RO and its annotations. Verify what ROHub
stores and returns before extending Update or Sync to arbitrary annotations.

The export offers one semantic crosswalk:

| Name | Proposed ID | Source |
| --- | --- | --- |
| ARP - ROHub | arp-rohub | ARP profile metadata |

Schema.org RO-Crates use **No crosswalk**. Their metadata is passed through to
the ZIP metadata without semantic conversion. ZIP packaging is a transport
step rather than a Schema.org-to-ROHub crosswalk.

The `arp-rohub` document is registered through the existing crosswalk registry,
and the selected ID is saved with the individual export so later operations can
reuse it.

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
2. Build JSON-LD metadata from the source crate. Resolve properties
   through the actual JSON-LD context and preserve which entity owns each value.
   Apply approved ARP-to-Schema.org conversions, including structural changes
   where the existing mappings require them. For example, an ARP linked Keyword
   entity's keywordValue can become Schema.org keywords text.
3. Preserve remaining properties under their original vocabulary IRIs.
   An unmatched property should survive export rather than receive a guessed
   Schema.org equivalent.
4. Package the converted graph and workspace payloads as an RO-Crate ZIP, with
   the existing packaged-path adjustments, and submit it to ROHub's import API.
5. Wait for import and resolve the actual remote Research Object ID. Set and
   verify ROHub's native keyword list from mapped Schema.org keywords.
6. Inspect the generated RO-Crate during live testing to see how ROHub
   represents the imported graph.

The converted graph contains metadata statements produced by the crosswalk.
It can contain multiple entities and values. The crosswalk rules themselves
stay in RocKIT's crosswalk document.

The ZIP metadata contains the converted graph while the workspace source crate
keeps its original profile structure.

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
- Create packages the crosswalk-produced JSON-LD in the ZIP. ROHub imports it
  as annotations. Create also sets the native keyword list from mapped values so
  ROHub's keyword panel shows them. ROHub's ZIP import determines other initial
  native fields and access mode.
- `src/rohub-metadata.js` expands JSON-LD for Update's native field projection.
- `src/rohub-update-operation.js` handles supported native metadata and file
  additions, changes, and deletions on the existing Research Object.
- `src/rohub-metadata-update.js` resolves existing authors and updates supported
  native metadata. Missing/ambiguous authors are skipped with a completion
  warning. Unmappable licences are skipped silently.
- File baselines use SHA-256 in the individual export record's
  `rohubFileState`. Other providers use MD5. Keep this distinction.
- `src/rohub-sync-operation.js` reads the generated crate and native metadata,
  then downloads internal resources. The application localizes ROHub IDs, maps
  supported native fields into the remote crate using
  `services/rohub-sync-crosswalk.ts`, and applies the shared three-mode crate
  merge. Arbitrary annotation round trips still need live verification.

## Verification that must guide the next stage

ROHub imports the ZIP into its own storage model and generates its own
RO-Crate. Do not assume downloading that generated crate returns the original
uploaded document unchanged.

Use a small fixture containing a root scalar, repeated keywords, a linked
author and affiliation, a cited article/issue/volume chain, and an unmapped
ARP property. Check the following through the actual import/export cycle:

- The properties, values, types, and relationships survive ZIP import.
- The generated RO-Crate contains the submitted annotations.
- Local entity IDs can be associated with the corresponding remote entities.
- Native fields agree with imported annotations where both describe the same
  information.
- Supported native fields rebuild equivalent ARP metadata; other annotation
  fields need separate round-trip testing.

The original uploaded metadata, if separately retrievable, could restore the
exported state. It would not by itself include later edits made in ROHub.
Sync should use the current server metadata once its behavior is verified.

Do not promise an identical JSON round trip. Flattening linked ARP entities
can discard their original IDs or extra attributes. Preserve information where
possible and make any unavoidable loss explicit.

## Later annotation updates and richer Sync

ROHub's documented SDK supports annotation bodies in JSON-LD or Turtle and
individual RDF triples. This suggests a path for arbitrary metadata, but the
full linked-graph round trip has not yet been tested in this task.

An additional annotation-tracking file is not a prerequisite for the first
ZIP-based crosswalk export. Inspect imported annotation IDs and determine what
must be saved with the export record for retry and recovery.
Revisit tracking when implementing selective annotation replacement
and deletion, especially to preserve metadata added independently in ROHub.
The crosswalk ID alone identifies conversion rules, not ownership of remote
annotations.

Native-field Sync is implemented. Expand it to arbitrary annotation changes
after checking what ROHub returns from an edited Research Object.

## Checks

Run `yarn test` and `yarn build` in this plugin directory. If modifying the shared
crosswalks, also run their generation and validation checks and the relevant
registry/mapping tests in `theia-extensions/data-repository-manager`.

API reference:
https://reliance-eosc.github.io/ROHUB-API_documentation/html/rohub.ResearchObject.html

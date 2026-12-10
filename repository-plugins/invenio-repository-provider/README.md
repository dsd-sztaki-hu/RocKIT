# RocKIT InvenioRDM repository provider

This provider lets RocKIT save and validate a connection to an InvenioRDM repository.
Enter the repository base URL and a personal access token in **Add Repository**.
Validation calls the authenticated `GET /api/user/records?size=1` endpoint. An
account with no records is valid. URL detection checks the public records endpoint.

The provider creates an unpublished draft and uploads files referenced by the
RO-Crate, including `ro-crate-metadata.json`. The export form shows editable
RO-Crate values and offers the InvenioRDM crosswalks. The resource type is
selected from the connected repository's vocabulary. Form values override
crosswalk values. Zenodo access rights are translated to InvenioRDM record and
file visibility; embargoed exports require an end date.

## Crosswalk output in an InvenioRDM create request

The copied crosswalks currently produce Zenodo legacy deposit metadata. The provider converts
the following fields before `POST /api/records`:

| Crosswalk field | InvenioRDM request field |
| --- | --- |
| `title`, `publication_date`, `description`, `version`, `publisher` | Same names under `metadata` |
| `upload_type`, `publication_type`, `image_type` | `metadata.resource_type.id` (the export form selects an ID available in this repository) |
| `creators`, `contributors` | `metadata.creators` and `metadata.contributors` with `person_or_org`, identifiers, affiliations, and a controlled role for contributors |
| `keywords`, `subjects` | `metadata.subjects` as custom subject objects |
| `language` | `metadata.languages` with an ISO 639-3 ID when the source has one |
| `license` | `metadata.rights` with a license ID |
| `dates` | `metadata.dates` with an EDTF date or interval and a date type ID |
| `references` | `metadata.references` with `reference` strings |
| `related_identifiers` | `metadata.related_identifiers` with a detected scheme and relation type; alternate identifiers become `metadata.identifiers` |
| `notes`, `method` | `metadata.additional_descriptions` of type `other` or `methods` |
| `locations` | `metadata.locations.features`; coordinates become GeoJSON points |
| `access_right`, `embargo_date` | Top-level `access` record/file visibility and embargo |

Other Zenodo crosswalk fields are intentionally not copied into the create
request. `grants` contains a Zenodo grant ID, while InvenioRDM funding requires
a funder and award. Journal, imprint, part-of, conference, and thesis fields
need optional repository-specific custom fields; `imprint_publisher` is not the
record's `publisher`. `communities` and `prereserve_doi` are Zenodo-specific.
The crosswalk's DOI, access conditions, and some vocabulary-dependent fields
also need separate handling. Crosswalk mappings marked `needsReview` normally
produce no value unless a declared Schema.org source supplies one.

Saved draft exports appear on repository cards. Update reconciles files and
updates metadata on an unpublished draft using the saved crosswalk. Without a
crosswalk, it updates the RO-Crate root title, publication date, and description.
It keeps the draft's access settings and other repository metadata. The ARP and
Schema.org InvenioRDM crosswalks are independent copies of the Zenodo mappings.
Delete removes an unpublished
draft from InvenioRDM and then RocKIT removes its local export link. Published
records cannot be updated or deleted through this provider. Sync reads draft or
published records, downloads remote files, and merges metadata according to the
selected mode. Import creates a new local RO-Crate workspace from a record URL,
and Link associates an open RO-Crate with an existing record after showing a
title comparison. Both accept InvenioRDM record and upload URLs.

Run focused tests with `yarn --cwd repository-plugins/invenio-repository-provider test`.

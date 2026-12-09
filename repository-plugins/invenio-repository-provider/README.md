# RocKIT InvenioRDM repository provider

This provider lets RocKIT save and validate a connection to an InvenioRDM repository.
Enter the repository base URL and a personal access token in **Add Repository**.
Validation calls the authenticated `GET /api/user/records?size=1` endpoint. An
account with no records is valid. URL detection checks the public records endpoint.

The provider creates an unpublished draft and uploads files referenced by the
RO-Crate, including `ro-crate-metadata.json`. The export form starts blank and
offers a Zenodo crosswalk selector for experiments. Selected Zenodo crosswalk
output is converted to InvenioRDM's required title, publication date, resource
type, and creator fields. Form values override crosswalk values. Without a
crosswalk, enter the required values in the form. License ID is optional and
must be valid for the selected repository. Zenodo access rights are translated
to InvenioRDM record and file visibility; embargoed exports require an end date.

Saved draft exports appear on repository cards. Delete removes an unpublished
draft from InvenioRDM and then RocKIT removes its local export link. Published
records cannot be deleted through this provider. Import, update, sync, and
link are not yet available.

Run focused tests with `yarn --cwd repository-plugins/invenio-repository-provider test`.

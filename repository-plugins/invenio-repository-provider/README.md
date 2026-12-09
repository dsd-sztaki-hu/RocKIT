# RocKIT InvenioRDM repository provider

This provider lets RocKIT save and validate a connection to an InvenioRDM repository.
Enter the repository base URL and a personal access token in **Add Repository**.
Validation calls the authenticated `GET /api/user/records?size=1` endpoint. An
account with no records is valid. URL detection checks the public records endpoint.

The provider also creates a draft record from the root Dataset metadata and
uploads files referenced by the RO-Crate, including `ro-crate-metadata.json`.
The root Dataset must supply a title or name, publication date, and creator;
its resource type defaults to `dataset` from its `@type`. The export is left as
an unpublished draft. Import, update, sync, link, and delete are not yet available.

Run focused tests with `yarn --cwd repository-plugins/invenio-repository-provider test`.

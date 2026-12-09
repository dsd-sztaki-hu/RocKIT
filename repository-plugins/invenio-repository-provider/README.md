# RocKIT InvenioRDM repository provider

This provider lets RocKIT save and validate a connection to an InvenioRDM repository.
Enter the repository base URL and a personal access token in **Add Repository**.
Validation calls the authenticated `GET /api/user/records?size=1` endpoint. An
account with no records is valid. URL detection checks the public records endpoint.

The provider currently advertises only detection and validation. Create, import,
update, sync, link, and delete operations can be added independently later.

Run focused tests with `yarn --cwd repository-plugins/invenio-repository-provider test`.

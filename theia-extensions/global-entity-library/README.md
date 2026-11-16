# Global Entity Library

RocKIT widget for viewing and maintaining reusable entities stored in the
application-level `ROCKIT_ROOT_PATH/global-entities.json` file.

## Usage

Open **RO-Crate → Global Entity Library**. Records can be searched, added,
edited, and deleted. The widget follows the same Ant Design and Theia theme
integration as RocKIT's other manager tables.

RocKIT asks for permission the first time you open a crate without a saved
choice. Enabling automatic import copies existing and future authors and points
of contact, including contact details, into the library for use in other
workspaces. Change this choice with **RO-Crate → Toggle Global Contact Sync**.
RocKIT stores it in
`.rockit/global-entity-settings.json` in the workspace. RocKIT also records
approval locally, so a crate copied from another installation cannot enable
import on its own. Turning import off stops automatic imports and updates from
that workspace. Existing library records can be managed in the Global Entity
Library.

Sync uses the saved `ro-crate-metadata.json`. Crate edits and links to library
records are synchronized after the metadata is written to disk.

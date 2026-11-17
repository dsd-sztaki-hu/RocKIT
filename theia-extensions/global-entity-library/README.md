# Global Entity Library

RocKIT widget for viewing and maintaining reusable entities stored in the
application-level `ROCKIT_ROOT_PATH/global-entities.json` file.

## Usage

Open **RO-Crate → Global Entity Library**. Records can be searched, added,
edited, and deleted. The widget follows the same Ant Design and Theia theme
integration as RocKIT's other manager tables.

Each record has an editable **Display Name** in addition to its metadata name
(for example, **Author Name**). The display name is used in the library and
entity pickers so otherwise identical records can be labelled distinctly. When
a record has no display name, RocKIT initializes it from its metadata name.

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

Selecting a global record copies its metadata into the current crate and stores
a mapping between the crate entity ID and the global record ID. A mapped record
is shown only in the crate section of entity pickers, not repeated in the global
section. With automatic import enabled, later saved changes synchronize while
only one side has changed. If both the crate copy and global record changed
since their last shared version, RocKIT keeps both by creating a separate global
record instead of silently overwriting either version.

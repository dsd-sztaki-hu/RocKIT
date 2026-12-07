// ******************************************************************************************
// Copyright (C) 2022 Ericsson and others.
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// ******************************************************************************************

import { codicon, CommonCommands } from '@theia/core/lib/browser';
import { Command, nls } from '@theia/core/lib/common';
import { WorkspaceCommands } from '@theia/workspace/lib/browser';

export namespace FileNavigatorCommands {
    export const REVEAL_IN_NAVIGATOR = Command.toLocalizedCommand({
        id: 'navigator.reveal',
        label: 'Reveal in Explorer'
    }, 'theia/navigator/reveal');
    export const TOGGLE_HIDDEN_FILES = Command.toLocalizedCommand({
        id: 'navigator.toggle.hidden.files',
        label: 'Toggle Hidden Files'
    }, 'theia/navigator/toggleHiddenFiles');
    export const TOGGLE_AUTO_REVEAL = Command.toLocalizedCommand({
        id: 'navigator.toggle.autoReveal',
        category: CommonCommands.FILE_CATEGORY,
        label: 'Auto Reveal'
    }, 'theia/navigator/autoReveal', CommonCommands.FILE_CATEGORY_KEY);
    export const REFRESH_NAVIGATOR = Command.toLocalizedCommand({
        id: 'navigator.refresh',
        category: CommonCommands.FILE_CATEGORY,
        label: 'Refresh in Explorer',
        iconClass: codicon('refresh')
    }, 'theia/navigator/refresh', CommonCommands.FILE_CATEGORY_KEY);
    export const COLLAPSE_ALL = Command.toDefaultLocalizedCommand({
        id: 'navigator.collapse.all',
        category: CommonCommands.FILE_CATEGORY,
        label: 'Collapse Folders in Explorer',
        iconClass: codicon('collapse-all')
    });
    export const EXPAND_ALL = Command.toDefaultLocalizedCommand({
        id: 'navigator.expand.all',
        category: CommonCommands.FILE_CATEGORY,
        label: 'Expand Folders in Explorer',
        iconClass: codicon('expand-all')
    });
    export const TOGGLE_SEARCH = Command.toDefaultLocalizedCommand({
        id: 'navigator.toggle.search',
        category: CommonCommands.FILE_CATEGORY,
        label: 'Search Explorer',
        iconClass: codicon('search')
    });
    export const ADD_DATA_SOURCE_TOOLBAR: Command = {
        id: 'navigator.addDataSource.toolbar',
        iconClass: codicon('add')
    };
    export const OPEN_DOCUMENTATION: Command = {
        id: 'navigator.openDocumentation',
        label: nls.localize(
            'rockit/fileExplorer/openDocumentation',
            'Open Workspace Documentation',
        ),
        iconClass: codicon('info')
    };
    export const ADD_ROOT_FOLDER: Command = {
        id: 'navigator.addRootFolder'
    };
    export const COPY_ROOT_PATH = Command.toDefaultLocalizedCommand({
        id: 'navigator.copyRootPath',
        label: 'Copy Path'
    });
    export const FOCUS = Command.toDefaultLocalizedCommand({
        id: 'workbench.files.action.focusFilesExplorer',
        category: CommonCommands.FILE_CATEGORY,
        label: 'Focus on Files Explorer'
    });
    export const OPEN: Command = {
        id: 'navigator.open',
    };
    export const OPEN_WITH: Command = {
        id: 'navigator.openWith',
    };
    export const OPEN_DATA_SOURCE_AS_RO_CRATE: Command = {
        id: 'navigator.openDataSourceAsRoCrate',
        label: nls.localize(
            'rockit/fileExplorer/openDataSourceAsRoCrate',
            'Open as RO-Crate',
        ),
    };
    export const INCLUDE_IN_RO_CRATE_DESCRIPTION: Command = {
        id: 'navigator.includeInRoCrateDescription',
        label: nls.localize(
            'rockit/fileExplorer/includeDescription',
            'Include in RO-Crate Description',
        )
    };
    export const SCAN_UNREPRESENTED_WORKSPACE_FILES: Command = {
        id: 'navigator.scanUnrepresentedWorkspaceFiles',
    };
    export const INCLUDE_WORKSPACE_FILES_FOR_SAVE: Command = {
        id: 'navigator.includeWorkspaceFilesForSave',
    };
    export const OMIT_FROM_RO_CRATE_DESCRIPTION: Command = {
        id: 'navigator.omitFromRoCrateDescription',
        label: nls.localize(
            'rockit/fileExplorer/omitDescription',
            'Omit from RO-Crate Description',
        )
    };
    export const NEW_FILE_TOOLBAR: Command = {
        id: `${WorkspaceCommands.NEW_FILE.id}.toolbar`,
        iconClass: codicon('new-file')
    };
    export const NEW_FOLDER_TOOLBAR: Command = {
        id: `${WorkspaceCommands.NEW_FOLDER.id}.toolbar`,
        iconClass: codicon('new-folder')
    };

    /**
     * @deprecated since 1.21.0. Use WorkspaceCommands.COPY_RELATIVE_FILE_COMMAND instead.
     */
    export const COPY_RELATIVE_FILE_PATH = WorkspaceCommands.COPY_RELATIVE_FILE_PATH;
}

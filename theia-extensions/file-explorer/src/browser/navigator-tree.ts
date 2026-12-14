// ******************************************************************************************
// Copyright (C) 2017 TypeFox and others.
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

import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { FileTree, DirNode, FileStatNode } from '@theia/filesystem/lib/browser';
import { FileStat } from '@theia/filesystem/lib/common/files';
import URI from '@theia/core/lib/common/uri';
import { TreeNode, CompositeTreeNode, SelectableTreeNode, CompressionToggle } from '@theia/core/lib/browser';
import { FileNavigatorFilter } from './navigator-filter';
import { EXPLORER_COMPACT_FOLDERS, FileNavigatorPreferences } from '../common/navigator-preferences';

@injectable()
export class FileNavigatorTree extends FileTree {

    @inject(FileNavigatorFilter) protected readonly filter: FileNavigatorFilter;

    @inject(FileNavigatorPreferences) protected readonly navigatorPreferences: FileNavigatorPreferences;

    @inject(CompressionToggle) protected readonly compressionToggle: CompressionToggle;

    @postConstruct()
    protected init(): void {
        this.toDispose.push(this.filter.onFilterChanged(() => this.refresh()));
        this.navigatorPreferences.ready.then(() => this.toggleCompression());
        this.toDispose.push(this.navigatorPreferences.onPreferenceChanged(({ preferenceName }) => {
            if (preferenceName === EXPLORER_COMPACT_FOLDERS) {
                this.toggleCompression();
            }
        }));
    }

    protected toggleCompression(): void {
        this.compressionToggle.compress = this.navigatorPreferences.get(EXPLORER_COMPACT_FOLDERS, true);
        this.refresh();
    }

    override async resolveChildren(parent: CompositeTreeNode): Promise<TreeNode[]> {
        if (WorkspaceNode.is(parent)) {
            return [...parent.children];
        }
        return this.filter.filter(super.resolveChildren(parent));
    }

    protected override toNodeId(uri: URI, parent: CompositeTreeNode): string {
        const rootNode = NavigatorRootNode.find(parent);
        if (rootNode) {
            return this.createId(rootNode, uri);
        }
        return super.toNodeId(uri, parent);
    }
    createId(root: NavigatorRootNode, uri: URI): string {
        const id = super.toNodeId(uri, CompositeTreeNode.is(root) ? root : root.parent);
        return id === root.id ? id : `${root.id}:${id}`;
    }

    async createWorkspaceRoot(rootFolder: FileStat, workspaceNode: WorkspaceNode): Promise<WorkspaceRootNode> {
        const node = this.toNode(rootFolder, workspaceNode) as WorkspaceRootNode;
        Object.assign(node, {
            rootType: 'workspace',
            visible: true,
        });
        return node;
    }

    async createDataSourceRoot(rootFolder: FileStat, workspaceNode: WorkspaceNode): Promise<DataSourceRootNode> {
        const node = this.toNode(rootFolder, workspaceNode) as DataSourceRootNode;
        Object.assign(node, {
            rootType: 'data-source',
            visible: true,
        });
        return node;
    }
}

/**
 * File tree root node for multi-root workspaces.
 */
export interface WorkspaceNode extends CompositeTreeNode, SelectableTreeNode {
    children: (NavigatorHeaderNode | NavigatorRootNode)[];
}
export namespace WorkspaceNode {

    export const id = 'WorkspaceNodeId';
    export const name = 'WorkspaceNode';

    export function is(node: TreeNode | undefined): node is WorkspaceNode {
        return CompositeTreeNode.is(node) && node.id === WorkspaceNode.id;
    }

    /**
     * Create a `WorkspaceNode` that can be used as a `Tree` root.
     */
    export function createRoot(multiRootName?: string): WorkspaceNode {
        return {
            id: WorkspaceNode.id,
            name: multiRootName || WorkspaceNode.name,
            parent: undefined,
            children: [],
            visible: false,
            selected: false
        };
    }
}

export interface NavigatorHeaderNode extends TreeNode {
    parent: WorkspaceNode;
    headerType: 'workspace' | 'data-source';
}
export namespace NavigatorHeaderNode {
    export function is(node: unknown): node is NavigatorHeaderNode {
        return (
            TreeNode.is(node) &&
            WorkspaceNode.is(node.parent) &&
            (node as { headerType?: string }).headerType !== undefined
        );
    }

    export function create(
        headerType: 'workspace' | 'data-source',
        name: string,
        parent: WorkspaceNode,
    ): NavigatorHeaderNode {
        return {
            id: `navigator-header:${headerType}`,
            name,
            parent,
            visible: true,
            headerType,
        };
    }
}

/**
 * A node representing a folder from a multi-root workspace.
 */
export interface WorkspaceRootNode extends DirNode {
    parent: WorkspaceNode;
    rootType: 'workspace';
}
export namespace WorkspaceRootNode {

    export function is(node: unknown): node is WorkspaceRootNode {
        return (
            DirNode.is(node) &&
            WorkspaceNode.is(node.parent) &&
            (node as { rootType?: string }).rootType === 'workspace'
        );
    }

    export function find(node: TreeNode | undefined): WorkspaceRootNode | undefined {
        if (node) {
            if (is(node)) {
                return node;
            }
            return find(node.parent);
        }
    }
}

export interface DataSourceRootNode extends FileStatNode {
    parent: WorkspaceNode;
    rootType: 'data-source';
}
export namespace DataSourceRootNode {
    export function is(node: unknown): node is DataSourceRootNode {
        return (
            FileStatNode.is(node) &&
            WorkspaceNode.is(node.parent) &&
            (node as { rootType?: string }).rootType === 'data-source'
        );
    }
}

export type NavigatorRootNode = WorkspaceRootNode | DataSourceRootNode;
export namespace NavigatorRootNode {
    export function is(node: unknown): node is NavigatorRootNode {
        return WorkspaceRootNode.is(node) || DataSourceRootNode.is(node);
    }

    export function find(node: TreeNode | undefined): NavigatorRootNode | undefined {
        if (node) {
            if (is(node)) {
                return node;
            }
            return find(node.parent);
        }
    }
}

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { AbstractDialog } from '@theia/core/lib/browser';
import { Message } from '@lumino/messaging';
import * as React from 'react';
import { createRoot, Root } from 'react-dom/client';
import DnsIcon from '@mui/icons-material/Dns';
import StorageIcon from '@mui/icons-material/Storage';
import DatasetIcon from '@mui/icons-material/Dataset';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import LinkOffIcon from '@mui/icons-material/LinkOff';
import LinkIcon from '@mui/icons-material/Link';
import FileUploadOutlinedIcon from '@mui/icons-material/FileUploadOutlined';
import FileDownloadOutlinedIcon from '@mui/icons-material/FileDownloadOutlined';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import EditIcon from '@mui/icons-material/Edit';
import { RepositoryAuthenticationIndicator } from './repository-authentication-indicator';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import {
    DataRepositoryConfig,
    DataRepositoryExportTarget,
    DataRepositorySelection,
    RepositorySyncMode
} from '../types';
import { DataRepositoryConfigDialog } from './data-repository-config-dialog';
import { DataRepositoryStoreService } from '../services/data-repository-store-service';
import '../styles/data-repository-selector-dialog.css';
import { nls } from '@theia/core/lib/common/nls';
import { ExportDeleteAction } from './data-repository-export-delete-dialog';
import { RepositoryAuthenticationResult, RepositoryOperation } from '../repository-provider-registry';
import { RepositoryProviderService } from '../repository-provider-service';

export type DeleteExportTargetHandler = (
    repository: DataRepositoryConfig,
    target: DataRepositoryExportTarget,
    action: ExportDeleteAction
) => Promise<boolean>;

export class DataRepositorySelectorDialog extends AbstractDialog<DataRepositorySelection | undefined> {

    private reactRoot: Root | undefined;
    private result: DataRepositorySelection | undefined;
    private openSyncMenuKey: string | undefined;
    private openDeleteMenuKey: string | undefined;
    private syncMenuOpensUpward = false;
    private deleteMenuOpensUpward = false;
    private selectionPending = false;
    private selectionError: string | undefined;

    constructor(
        private repositories: DataRepositoryConfig[],
        private readonly storeService: DataRepositoryStoreService,
        private readonly providerService: RepositoryProviderService,
        private readonly hasWorkspace: boolean = true,
        private readonly exportTargetsByRepositoryId: Record<string, DataRepositoryExportTarget[]> = {},
        private readonly onShowRecentValidationResponse?: () => void,
        private readonly onDeleteExportTarget?: DeleteExportTargetHandler,
        private readonly onEditExportTarget?: (
            repository: DataRepositoryConfig,
            target: DataRepositoryExportTarget
        ) => Promise<boolean>,
        private readonly selectionOperation?: 'link',
        private readonly repositoryFilter?: (repository: DataRepositoryConfig) => boolean
    ) {
        super({
            title: selectionOperation === 'link'
                ? nls.localize('rockit/dataRepository/selectRepositoryAccount', 'Select Repository Account')
                : nls.localize('rockit/dataRepository/selectRepository', 'Select Data Repository')
        });

        this.contentNode.style.width = '720px';
        this.contentNode.style.maxWidth = '90vw';
        this.contentNode.style.height = this.selectionOperation === 'link' ? 'auto' : '560px';
        this.contentNode.style.maxHeight = '85vh';
        this.contentNode.style.padding = '0';

        if (this.onShowRecentValidationResponse) {
            const validationButton = this.appendButton(nls.localize('rockit/dataRepository/lastValidationError', 'Last Validation Error'), false);
            validationButton.classList.add('data-repo-selector__validation-error-button');
            validationButton.addEventListener('click', () => this.onShowRecentValidationResponse?.());
        }
        if (this.selectionOperation !== 'link') {
            const linkButton = this.appendButton(nls.localize('rockit/dataRepository/linkToRemoteShort', 'Link to Remote'), false);
            linkButton.classList.add('data-repo-selector__link-button');
            linkButton.disabled = !this.hasWorkspace;
            if (!this.hasWorkspace) {
                linkButton.title = nls.localize(
                    'rockit/dataRepository/workspaceRequiredForExportOrLink',
                    'Open a workspace before exporting or linking a local dataset.'
                );
            }
            linkButton.addEventListener('click', () => this.handleLinkLocalToRemote());
        }
        const addButton = this.appendButton(nls.localize('rockit/dataRepository/addRepository', 'Add Repository'), true);
        addButton.addEventListener('click', () => void this.handleAddRepository());
        const cancelButton = this.appendCloseButton();
        cancelButton.classList.add('data-repo-selector__cancel-button');

        // Automatically refresh list when store changes
        const listener = this.storeService.onDidChange(() => this.loadRepositories());
        this.toDispose.push(listener);
    }

    get value(): DataRepositorySelection | undefined {
        return this.result;
    }

    protected isValid(value: DataRepositorySelection | undefined): boolean {
        return this.selectionOperation !== 'link' ||
            !!(value?.repository && this.hasWorkspace &&
                this.providerService.supports(value.repository, 'link'));
    }

    protected async loadRepositories() {
        try {
            const repositories = await this.storeService.loadRepositories();
            this.repositories = repositories.filter(repo => !this.repositoryFilter || this.repositoryFilter(repo));
            this.selectionError = undefined;
            this.render();
        } catch (error) {
            console.error("Failed to load repositories:", error);
        }
    }

    protected async handleSelect(
        repo: DataRepositoryConfig,
        exportTarget?: DataRepositoryExportTarget,
        action: 'export' | 'sync' | 'import' | 'link' = 'export',
        syncMode?: RepositorySyncMode
    ) {
        if (this.selectionPending) return;
        this.selectionPending = true;
        this.selectionError = undefined;
        try {
            const provider = this.providerService.getProviderForRepository(repo);
            if (provider?.connection?.authentication === 'provider') {
                const status = await this.providerService.executeForRepository<
                    { repository: DataRepositoryConfig }, RepositoryAuthenticationResult
                >(repo, 'authenticationStatus', { repository: repo });
                const expiresAt = status?.expirationDate ? Date.parse(status.expirationDate) : undefined;
                if (status?.authenticated !== true ||
                    (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= Date.now()))) {
                    this.selectionError = nls.localize('rockit/dataRepository/signInBeforeOperation',
                        'Sign in to {0} before using repository operations. Edit the repository to sign in.',
                        provider.displayName || repo.title);
                    this.render();
                    return;
                }
            }
            this.result = { repository: repo, exportTarget, action, syncMode };
            this.accept();
        } catch (error) {
            this.selectionError = nls.localize('rockit/dataRepository/signInCheckFailed',
                'Could not check sign-in status: {0}', error instanceof Error ? error.message : String(error));
            this.render();
        } finally {
            this.selectionPending = false;
        }
    }

    protected handleLinkLocalToRemote(): void {
        this.result = { action: 'link' };
        this.accept();
    }

    protected async handleAddRepository() {
        const dialog = new DataRepositoryConfigDialog(
            undefined,
            this.providerService.listProviders(),
            this.providerService
        );
        const result = await dialog.open();
        if (result) {
            await this.storeService.saveRepository(result);
        }
    }

    protected async handleEditRepository(repo: DataRepositoryConfig) {
        const dialog = new DataRepositoryConfigDialog(
            repo,
            this.providerService.listProviders(),
            this.providerService
        );
        const result = await dialog.open();
        if (result) {
            await this.storeService.saveRepository(result);
        }
    }

    protected showExportError(target: DataRepositoryExportTarget): void {
        const dialog = new ConfirmDialog({
            title: nls.localize('rockit/dataRepository/exportErrorDetails', 'Export error details'),
            msg: target.errorMessage || nls.localize(
                'rockit/dataRepository/noErrorDetailsAvailable',
                'No error details are available.'
            ),
        });
        void dialog.open();
    }

    protected async handleEditExport(repo: DataRepositoryConfig, target: DataRepositoryExportTarget): Promise<void> {
        if (await this.onEditExportTarget?.(repo, target)) {
            this.render();
        }
    }

    protected async handleDeleteExport(
        repo: DataRepositoryConfig,
        target: DataRepositoryExportTarget,
        action: ExportDeleteAction
    ): Promise<void> {
        this.openDeleteMenuKey = undefined;
        this.deleteMenuOpensUpward = false;
        this.render();
        if (await this.onDeleteExportTarget?.(repo, target, action)) {
            this.exportTargetsByRepositoryId[repo.id] =
                (this.exportTargetsByRepositoryId[repo.id] ?? []).filter(candidate =>
                    (candidate.recordId || candidate.mappingFile) !== (target.recordId || target.mappingFile)
                );
            this.render();
        }
    }

    protected render(): void {
        if (!this.reactRoot) {
            this.reactRoot = createRoot(this.contentNode);
        }

        const hasRepositoriesWithoutType = this.repositories.some(
            repository => !repository.providerId?.trim()
        );

        this.reactRoot.render(
            <div
                className={`data-repo-selector${this.selectionOperation === 'link' ? ' data-repo-selector--accounts' : ''}`}
                onClick={() => {
                    if (this.openSyncMenuKey) {
                        this.openSyncMenuKey = undefined;
                        this.syncMenuOpensUpward = false;
                        this.render();
                    }
                    if (this.openDeleteMenuKey) {
                        this.openDeleteMenuKey = undefined;
                        this.deleteMenuOpensUpward = false;
                        this.render();
                    }
                }}
            >
                <div className="data-repo-selector__content">
                    <div className="data-repo-selector__header">
                        <div className="data-repo-selector__icon-wrapper">
                            <DnsIcon className="data-repo-selector__header-icon" />
                        </div>
                        <div>
                            <div className="data-repo-selector__title">{this.selectionOperation === 'link'
                                ? nls.localize('rockit/dataRepository/chooseAccount', 'Choose Account')
                                : nls.localize('rockit/dataRepository/chooseRepository', 'Choose Repository')}</div>
                            <div className="data-repo-selector__description">
                                {this.selectionOperation === 'link'
                                    ? nls.localize(
                                        'rockit/dataRepository/chooseLinkRepositoryDescription',
                                        'Multiple accounts are configured for this repository. Select the account to use for linking.'
                                    )
                                    : nls.localize('rockit/dataRepository/chooseRepositoryDescription', 'Select a remote repository to browse collections.')}
                            </div>
                        </div>
                    </div>

                    {this.selectionError && <div className="data-repo-selector__operation-error" role="alert">
                        <ErrorOutlineIcon />
                        <span>{this.selectionError}</span>
                    </div>}
                    {hasRepositoriesWithoutType && (
                        <div className="data-repo-selector__missing-type-warning" role="alert">
                            <WarningAmberOutlinedIcon className="data-repo-selector__missing-type-warning-icon" />
                            <div>
                                <div className="data-repo-selector__missing-type-warning-title">
                                    {nls.localize(
                                        'rockit/dataRepository/repositoryTypeRequired',
                                        'Repository type required'
                                    )}
                                </div>
                                <div className="data-repo-selector__missing-type-warning-description">
                                    {nls.localize(
                                        'rockit/dataRepository/repositoriesMissingTypeWarning',
                                        'Some configured repositories do not have a repository type. Operations are unavailable for those repositories. Edit each affected repository and select a repository type to enable its operations.'
                                    )}
                                </div>
                            </div>
                        </div>
                    )}

                    {this.selectionOperation === 'link' &&
                        !this.repositories.some(repo => this.providerService.supports(repo, 'link')) && (
                        <div className="data-repo-selector__missing-type-warning" role="alert">
                            {nls.localize(
                                'rockit/dataRepository/noLinkRepository',
                                'No configured repository supports linking. Add or edit a repository with an available provider that supports linking.'
                            )}
                        </div>
                    )}

                    <div className="data-repo-selector__body">
                        {this.repositories.length === 0 ? (
                            <div className="data-repo-selector__state-msg">
                                <div className="data-repo-selector__empty-box">
                                    <StorageIcon className="data-repo-selector__empty-icon" />
                                    <div className="data-repo-selector__empty-title">{nls.localize('rockit/dataRepository/noRepositoriesFound', 'No Repositories Found')}</div>
                                    <p className="data-repo-selector__empty-desc">
                                        {nls.localize('rockit/dataRepository/noRepositoriesConfigured', 'No data repositories have been configured yet.')}
                                    </p>
                                </div>
                            </div>
                        ) : (
                            this.repositories.map(repo => this.renderRepository(repo))
                        )}
                    </div>
                </div>
            </div>
        );
    }

    protected renderRepository(repo: DataRepositoryConfig): React.ReactNode {
        const exportTargets = this.selectionOperation === 'link'
            ? [] : this.exportTargetsByRepositoryId[repo.id] ?? [];
        const provider = this.providerService.getProviderForRepository(repo);
        const isRepositoryTypeMissing = !repo.providerId?.trim();
        const supports = (operation: RepositoryOperation) =>
            !!repo.providerId && this.providerService.supports(repo, operation);
        return (
            <div key={repo.id} className="data-repo-selector__repo-group">
                <div
                    className={`data-repo-selector__item${this.selectionOperation === 'link' ? ' data-repo-selector__item--account' : ''}`}
                    title={repo.baseUrl}
                >
                    {this.selectionOperation === 'link' && <button
                        className="data-repo-selector__account-select"
                        aria-label={nls.localize('rockit/dataRepository/linkViaRepository', 'Link via {0}', repo.title)}
                        title={!supports('link')
                            ? nls.localize('rockit/dataRepository/linkUnavailable', 'This repository does not have an available provider that supports linking.')
                            : undefined}
                        disabled={!this.hasWorkspace || !supports('link')}
                        onClick={() => void this.handleSelect(repo, undefined, 'link')}
                    >
                        <span className="data-repo-selector__account-select-label">
                            {nls.localize('rockit/dataRepository/select', 'Select')}
                            <LinkIcon aria-hidden="true" />
                        </span>
                    </button>}
                    <div className="data-repo-selector__item-content">
                        <div className="data-repo-selector__item-icon-box">
                            <StorageIcon className="data-repo-selector__item-icon" />
                        </div>
                        <div className="data-repo-selector__item-details">
                            <div className="data-repo-selector__item-title-row">
                                <div className="data-repo-selector__item-title">{repo.title}</div>
                                <RepositoryAuthenticationIndicator repository={repo} providerService={this.providerService} />
                                {isRepositoryTypeMissing && (
                                    <span
                                        className="data-repo-selector__missing-type-indicator"
                                        role="img"
                                        title={nls.localize(
                                            'rockit/dataRepository/repositoryTypeMissingFromConfig',
                                            'Repository type is missing from this repository configuration.'
                                        )}
                                        aria-label={nls.localize(
                                            'rockit/dataRepository/repositoryTypeMissingFromConfig',
                                            'Repository type is missing from this repository configuration.'
                                        )}
                                    >
                                        <WarningAmberOutlinedIcon />
                                    </span>
                                )}
                                <button
                                    className="data-repo-selector__edit-repository"
                                    title={nls.localize('rockit/dataRepository/editRepository', 'Edit Repository')}
                                    aria-label={nls.localize(
                                        'rockit/dataRepository/editRepositoryNamed',
                                        'Edit repository {0}',
                                        repo.title
                                    )}
                                    onClick={event => {
                                        event.stopPropagation();
                                        void this.handleEditRepository(repo);
                                    }}
                                >
                                    <EditIcon />
                                </button>
                            </div>
                            <div className="data-repo-selector__item-url">{repo.baseUrl}</div>
                            {repo.providerId && (
                                <div className="data-repo-selector__item-url">
                                    {provider?.displayName ?? nls.localize(
                                        'rockit/dataRepository/providerUnavailable',
                                        'Provider unavailable: {0}',
                                        repo.providerId
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                    <div
                        className="data-repo-selector__export-actions data-repo-selector__repo-actions"
                    >
                        {this.selectionOperation !== 'link' && supports('import') && <button
                            className="data-repo-selector__export-action"
                            title={nls.localize('rockit/dataRepository/importFromRemote', 'Import from remote')}
                            aria-label={nls.localize(
                                'rockit/dataRepository/importFromRepository',
                                'Import from {0}',
                                repo.title
                            )}
                            onClick={() => void this.handleSelect(repo, undefined, 'import')}
                        >
                            <FileDownloadOutlinedIcon className="data-repo-selector__export-update-icon" />
                        </button>}
                        {this.selectionOperation !== 'link' && supports('create') && <button
                            className="data-repo-selector__export-action"
                            title={this.hasWorkspace
                                ? nls.localize('rockit/dataRepository/newExport', 'New export')
                                : nls.localize(
                                    'rockit/dataRepository/workspaceRequiredForExportOrLink',
                                    'Open a workspace before exporting or linking a local dataset.'
                                )}
                            aria-label={nls.localize(
                                'rockit/dataRepository/exportToRepository',
                                'Export to {0}',
                                repo.title
                            )}
                            disabled={!this.hasWorkspace}
                            onClick={() => void this.handleSelect(repo)}
                        >
                            <FileUploadOutlinedIcon className="data-repo-selector__export-update-icon" />
                        </button>}
                    </div>
                </div>
                {exportTargets.length > 0 && (
                    <div className="data-repo-selector__exports">
                        {exportTargets.map(target => {
                            const menuKey = `${repo.id}:${target.recordId || target.mappingFile}`;
                            const unlinkOnly = repo.providerId === 'rohub' && !target.pid;
                            return (
                            <div
                                key={menuKey}
                                className="data-repo-selector__export-item"
                            >
                                <div className="data-repo-selector__export-icon-box">
                                    <DatasetIcon className="data-repo-selector__export-icon" />
                                </div>
                                <div className="data-repo-selector__export-details">
                                    <div className="data-repo-selector__item-title-row">
                                        <div className="data-repo-selector__export-title">
                                            {target.datasetName || target.pid}
                                        </div>
                                        {this.onEditExportTarget && repo.providerId !== 'rohub' && <button
                                            className="data-repo-selector__edit-repository"
                                            title={nls.localize('rockit/dataRepository/editExport', 'Edit export')}
                                            aria-label={nls.localize(
                                                'rockit/dataRepository/editExportNamed',
                                                'Edit export {0}',
                                                target.datasetName || target.pid
                                            )}
                                            onClick={event => {
                                                event.stopPropagation();
                                                void this.handleEditExport(repo, target);
                                            }}
                                        >
                                            <EditIcon />
                                        </button>}
                                    </div>
                                    <a
                                        className="data-repo-selector__export-url"
                                        href={target.target}
                                        target="_blank"
                                        rel="noreferrer"
                                        title={target.target}
                                        onClick={event => event.stopPropagation()}
                                    >
                                        {this.formatTargetLinkLabel(target)}
                                    </a>
                                    <div className="data-repo-selector__export-meta">
                                        {target.lastSuccessfulActionAt
                                            ? nls.localize(
                                                'rockit/dataRepository/lastSuccessfullyModified',
                                                'Last successfully modified {0}',
                                                this.formatDate(target.lastSuccessfulActionAt)
                                            )
                                            : ''}
                                    </div>
                                    {(target.status === 'failed' || target.status === 'cancelled') && (
                                        <div className="data-repo-selector__export-failure-row">
                                            <span className="data-repo-selector__export-failure-status">
                                                {target.status === 'failed'
                                                    ? nls.localize('rockit/dataRepository/exportFailedStatus', 'Failed')
                                                    : nls.localize('rockit/dataRepository/exportCancelledStatus', 'Cancelled')}
                                            </span>
                                            {target.status === 'failed' && (
                                                <button
                                                    className="data-repo-selector__export-error-details"
                                                    title={nls.localize('rockit/dataRepository/showErrorDetails', 'Show error details')}
                                                    onClick={event => {
                                                        event.stopPropagation();
                                                        this.showExportError(target);
                                                    }}
                                                >
                                                    <ErrorOutlineIcon />
                                                    {nls.localize('rockit/dataRepository/details', 'Details')}
                                                </button>
                                            )}
                                        </div>
                                    )}
                                </div>
                                <div className="data-repo-selector__export-actions">
                                    {supports('sync') && <div className="data-repo-selector__sync-control">
                                        <button
                                            className="data-repo-selector__export-action"
                                            title={nls.localize('rockit/dataRepository/syncOptions', 'Sync options')}
                                            aria-label={nls.localize(
                                                'rockit/dataRepository/syncOptionsFor',
                                                'Sync options for {0}',
                                                target.datasetName || target.pid
                                            )}
                                            aria-expanded={this.openSyncMenuKey === menuKey}
                                            onClick={event => {
                                                event.stopPropagation();
                                                if (this.openSyncMenuKey === menuKey) {
                                                    this.openSyncMenuKey = undefined;
                                                    this.syncMenuOpensUpward = false;
                                                } else {
                                                    this.openDeleteMenuKey = undefined;
                                                    this.deleteMenuOpensUpward = false;
                                                    this.syncMenuOpensUpward = this.shouldMenuOpenUpward(event.currentTarget, 184);
                                                    this.openSyncMenuKey = menuKey;
                                                }
                                                this.render();
                                            }}
                                        >
                                            <FileDownloadOutlinedIcon className="data-repo-selector__export-update-icon" />
                                        </button>
                                        {this.openSyncMenuKey === menuKey && (
                                            <div
                                                className={`data-repo-selector__options-menu data-repo-selector__sync-menu${
                                                    this.syncMenuOpensUpward ? ' data-repo-selector__options-menu--upward' : ''
                                                }`}
                                                role="menu"
                                                onClick={event => event.stopPropagation()}
                                            >
                                                {this.renderSyncMenuItem(repo, target, 'complete',
                                                    nls.localize('rockit/dataRepository/completeSync', 'Complete sync'),
                                                    nls.localize('rockit/dataRepository/completeSyncShort', 'Use remote metadata and structure'))}
                                                {this.renderSyncMenuItem(repo, target, 'remote-additions',
                                                    nls.localize('rockit/dataRepository/keepRemoteAdditions', 'Download remote additions'),
                                                    nls.localize('rockit/dataRepository/keepRemoteAdditionsShort', 'Keep local edits, add remote entities'))}
                                                {this.renderSyncMenuItem(repo, target, 'local-additions',
                                                    nls.localize('rockit/dataRepository/keepLocalAdditions', 'Keep only local additions'),
                                                    nls.localize('rockit/dataRepository/keepLocalAdditionsShort', 'Use remote edits, retain new local entities'))}
                                            </div>
                                        )}
                                    </div>}
                                    {supports('update') && <button
                                        className="data-repo-selector__export-action"
                                        disabled={repo.providerId === 'rohub' && !target.pid}
                                        title={repo.providerId === 'rohub' && !target.pid
                                            ? nls.localize('rockit/dataRepository/rohubUpdateRequiresLink', 'Link the existing Research Object before uploading updates')
                                            : nls.localize('rockit/dataRepository/uploadUpdates', 'Upload updates')}
                                        aria-label={nls.localize(
                                            'rockit/dataRepository/uploadUpdatesTo',
                                            'Upload updates to {0}',
                                            target.datasetName || target.pid
                                        )}
                                        onClick={() => void this.handleSelect(repo, target)}
                                    >
                                        <FileUploadOutlinedIcon className="data-repo-selector__export-update-icon" />
                                    </button>}
                                    {this.onDeleteExportTarget && (
                                        <div className="data-repo-selector__delete-control">
                                            <button
                                                className={`data-repo-selector__export-action${unlinkOnly ? '' : ' data-repo-selector__export-action--delete'}`}
                                                title={unlinkOnly
                                                    ? nls.localize('rockit/dataRepository/removeLocalExportEntry', 'Remove local export entry')
                                                    : nls.localize('rockit/dataRepository/deleteOptions', 'Delete options')}
                                                aria-label={unlinkOnly ? nls.localize(
                                                    'rockit/dataRepository/removeLocalExportEntryFor',
                                                    'Remove local export entry for {0}',
                                                    target.datasetName || target.pid
                                                ) : nls.localize(
                                                    'rockit/dataRepository/deleteOptionsFor',
                                                    'Delete options for {0}',
                                                    target.datasetName || target.pid
                                                )}
                                                aria-expanded={unlinkOnly ? undefined : this.openDeleteMenuKey === menuKey}
                                                    onClick={event => {
                                                        event.stopPropagation();
                                                        if (unlinkOnly) {
                                                            void this.handleDeleteExport(repo, target, 'unlink');
                                                            return;
                                                        }
                                                        this.openSyncMenuKey = undefined;
                                                        this.syncMenuOpensUpward = false;
                                                        if (this.openDeleteMenuKey === menuKey) {
                                                        this.openDeleteMenuKey = undefined;
                                                        this.deleteMenuOpensUpward = false;
                                                    } else {
                                                        const buttonRect = event.currentTarget.getBoundingClientRect();
                                                        const scrollViewport = event.currentTarget.closest(
                                                            '.data-repo-selector__body'
                                                        )?.getBoundingClientRect();
                                                        const menuHeight = 112;
                                                        const spaceBelow = scrollViewport
                                                            ? scrollViewport.bottom - buttonRect.bottom
                                                            : window.innerHeight - buttonRect.bottom;
                                                        const spaceAbove = scrollViewport
                                                            ? buttonRect.top - scrollViewport.top
                                                            : buttonRect.top;
                                                        this.deleteMenuOpensUpward =
                                                            spaceBelow < menuHeight && spaceAbove > spaceBelow;
                                                        this.openDeleteMenuKey = menuKey;
                                                    }
                                                    this.render();
                                                }}
                                            >
                                                {unlinkOnly ? <LinkOffIcon /> : <DeleteOutlineIcon />}
                                            </button>
                                            {!unlinkOnly && this.openDeleteMenuKey === menuKey && (
                                                <div
                                                    className={`data-repo-selector__delete-menu${
                                                        this.deleteMenuOpensUpward
                                                            ? ' data-repo-selector__delete-menu--upward'
                                                            : ''
                                                    }`}
                                                    role="menu"
                                                    onClick={event => event.stopPropagation()}
                                                >
                                                    <button
                                                        role="menuitem"
                                                        onClick={() => void this.handleDeleteExport(repo, target, 'unlink')}
                                                    >
                                                        <LinkOffIcon />
                                                        <span>
                                                            <strong>{nls.localize('rockit/dataRepository/unlink', 'Unlink')}</strong>
                                                            <small>{nls.localize('rockit/dataRepository/keepRemoteDataset', 'Keep remote dataset')}</small>
                                                        </span>
                                                    </button>
                                                    {supports('delete') && <button
                                                        className="data-repo-selector__delete-menu-danger"
                                                        role="menuitem"
                                                        onClick={() => void this.handleDeleteExport(repo, target, 'delete')}
                                                    >
                                                        <DeleteOutlineIcon />
                                                        <span>
                                                            <strong>{nls.localize('rockit/dataRepository/delete', 'Delete')}</strong>
                                                            <small>{nls.localize('rockit/dataRepository/removeFromRepository', 'Remove from repository')}</small>
                                                        </span>
                                                    </button>}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </div>
                        )})}
                    </div>
                )}
            </div>
        );
    }

    protected renderSyncMenuItem(
        repo: DataRepositoryConfig,
        target: DataRepositoryExportTarget,
        mode: RepositorySyncMode,
        label: string,
        description: string
    ): React.ReactNode {
        return (
            <button role="menuitem" onClick={() => void this.handleSelect(repo, target, 'sync', mode)}>
                <FileDownloadOutlinedIcon />
                <span>
                    <strong>{label}</strong>
                    <small>{description}</small>
                </span>
            </button>
        );
    }

    protected shouldMenuOpenUpward(button: HTMLElement, menuHeight: number): boolean {
        const buttonRect = button.getBoundingClientRect();
        const scrollViewport = button.closest('.data-repo-selector__body')?.getBoundingClientRect();
        const spaceBelow = scrollViewport
            ? scrollViewport.bottom - buttonRect.bottom
            : window.innerHeight - buttonRect.bottom;
        const spaceAbove = scrollViewport
            ? buttonRect.top - scrollViewport.top
            : buttonRect.top;
        return spaceBelow < menuHeight && spaceAbove > spaceBelow;
    }

    protected formatDate(value: string): string {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
            return value;
        }
        const languageId = nls.localization?.languageId ?? nls.locale ?? nls.defaultLocale;
        return date.toLocaleString(languageId.toLowerCase().startsWith('hu') ? 'hu-HU' : 'en-US');
    }

    protected formatTargetLinkLabel(target: DataRepositoryExportTarget): string {
        if (target.importJobId && !target.pid) return nls.localize(
            'rockit/dataRepository/openRohub', 'Open ROHub'
        );
        return target.pid || this.extractPersistentId(target.target) || target.target;
    }

    protected extractPersistentId(value: string): string | undefined {
        try {
            const url = new URL(value);
            const persistentId = url.searchParams.get('persistentId');
            if (persistentId?.trim()) {
                return persistentId.trim();
            }
            if (url.hostname.toLowerCase() === 'hdl.handle.net') {
                const handle = decodeURIComponent(url.pathname).replace(/^\/+/, '');
                return handle ? `hdl:${handle}` : undefined;
            }
        } catch {
            // Keep fallback label.
        }
        return undefined;
    }

    protected onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.render();
    }

    protected onBeforeDetach(msg: Message): void {
        if (this.reactRoot) {
            this.reactRoot.unmount();
            this.reactRoot = undefined;
        }
        super.onBeforeDetach(msg);
    }
}

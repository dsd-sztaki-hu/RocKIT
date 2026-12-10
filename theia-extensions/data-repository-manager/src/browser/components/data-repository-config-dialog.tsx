// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { AbstractDialog, Message } from '@theia/core/lib/browser';
import { MessageService } from '@theia/core/lib/common/message-service';
import * as React from 'react';
import { createRoot, Root } from 'react-dom/client';
import DnsIcon from '@mui/icons-material/Dns';
import LinkIcon from '@mui/icons-material/Link';
import VpnKeyIcon from '@mui/icons-material/VpnKey';
import Visibility from '@mui/icons-material/Visibility';
import VisibilityOff from '@mui/icons-material/VisibilityOff';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import { IconButton } from '@mui/material';
import { nls } from '@theia/core/lib/common/nls';

import { DataRepositoryConfig } from '../types';
import { DataRepositorySuccessDialog } from './data-repository-success-dialog';
import {
    RepositoryAuthenticationResult,
    RepositoryDetectionResult,
    RepositoryProviderRegistration,
    localizeRepositoryText
} from '../repository-provider-registry';
import { RepositoryProviderService } from '../repository-provider-service';
import '../styles/data-repository-config-dialog.css';

export class DataRepositoryConfigDialog extends AbstractDialog<DataRepositoryConfig | undefined> {

    private reactRoot: Root | undefined;
    
    // Form State
    private titleValue: string = '';
    private baseUrlValue: string = '';
    private apiKeyValue: string = '';
    private providerIdValue: string = '';
    private readonly repositoryId: string;
    
    private isEditingKey = true; 
    private showKey = false; 
    private isTesting = false; 
    private isAuthenticating = false;
    private authenticationResult: RepositoryAuthenticationResult | undefined;
    private isDetecting = false;
    private errorMsg: string | null = null;
    private result: DataRepositoryConfig | undefined;

    constructor(
        private readonly repoToEdit?: DataRepositoryConfig,
        private readonly providers: RepositoryProviderRegistration[] = [],
        private readonly providerService?: RepositoryProviderService,
        private readonly messageService?: MessageService
    ) {
        super({
            title: repoToEdit
                ? nls.localize('rockit/dataRepository/editRepository', 'Edit Repository')
                : nls.localize('rockit/dataRepository/addRepository', 'Add Repository')
        });
        this.repositoryId = repoToEdit?.id || Date.now().toString();
        
        this.contentNode.style.width = '500px';
        this.contentNode.style.maxWidth = '90vw';
        this.contentNode.style.maxHeight = '90vh';
        this.contentNode.style.padding = '0';
        this.contentNode.style.display = 'flex';
        this.contentNode.style.flexDirection = 'column';
        // Actions are rendered in the React footer, so the native Theia control row is unused.
        this.controlPanel.remove();

        if (repoToEdit) {
            this.titleValue = repoToEdit.title;
            this.baseUrlValue = repoToEdit.baseUrl;
            this.apiKeyValue = repoToEdit.apiKey || '';
            this.providerIdValue = repoToEdit.providerId || '';
            this.isEditingKey = !repoToEdit.apiKey;
        }
    }

    get value(): DataRepositoryConfig | undefined {
        return this.result;
    }

    private async handleSaveAttempt() {
        const cleanTitle = this.titleValue.trim();
        let cleanBaseUrl = this.baseUrlValue.trim();
        const cleanApiKey = this.apiKeyValue.trim();

        if (!cleanTitle) {
            this.errorMsg = nls.localize('rockit/dataRepository/displayNameRequired', 'Name (Display) is required.');
            this.render(); return;
        }
        if (!cleanBaseUrl) {
            this.errorMsg = nls.localize('rockit/dataRepository/baseUrlRequired', 'Base URL is required.');
            this.render(); return;
        }
        const selectedProvider = this.providers.find(provider => provider.id === this.providerIdValue);
        if (!selectedProvider) {
            this.errorMsg = nls.localize('rockit/dataRepository/providerRequired', 'Repository Type is required.');
            this.render(); return;
        }
        const authentication = this.authenticationMode(selectedProvider);
        try {
            const parsedUrl = new URL(cleanBaseUrl);
            if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
                throw new Error("Invalid protocol");
            }
            cleanBaseUrl = cleanBaseUrl.replace(/\/+$/, '');
        } catch (e) {
            this.errorMsg = nls.localize('rockit/dataRepository/validBaseUrlRequired', 'Please enter a valid HTTP or HTTPS Base URL.');
            this.render(); return;
        }

        this.isTesting = true;
        this.errorMsg = null;
        this.render();

        let expirationDate: string | undefined = undefined;
        const repository: DataRepositoryConfig = {
            id: this.repositoryId,
            title: cleanTitle,
            baseUrl: cleanBaseUrl,
            apiKey: authentication === 'apiKey' ? cleanApiKey : undefined,
            providerId: this.providerIdValue,
        };

        // A repository can be configured before its API token is available.
        // Provider validation checks credentials, so run it once a token is supplied.
        if (authentication === 'apiKey' && !cleanApiKey) {
            this.result = repository;
            this.accept();
            return;
        }

        try {
            if (!this.providerService) {
                throw new Error('The repository provider service is unavailable.');
            }
            if (authentication === 'provider') {
                const authenticationStatus = await this.providerService.executeForRepository<
                    { repository: DataRepositoryConfig },
                    RepositoryAuthenticationResult
                >(repository, 'authenticationStatus', { repository });
                this.authenticationResult = authenticationStatus;
                if (!authenticationStatus?.authenticated) {
                    throw new Error(
                        nls.localize(
                            'rockit/dataRepository/signInRequired',
                            'Sign in to the repository before saving this connection.'
                        )
                    );
                }
                expirationDate = authenticationStatus.expirationDate;
            }
            const result = await this.providerService.executeForRepository<
                { repository: DataRepositoryConfig },
                { valid?: boolean; expirationDate?: string }
            >(repository, 'validate', { repository });
            if (!result?.valid) {
                throw new Error('The repository provider did not validate the connection.');
            }
            expirationDate = result.expirationDate || expirationDate;

            const successDialog = new DataRepositorySuccessDialog(cleanTitle, expirationDate);
            const confirmed = await successDialog.open();

            if (confirmed) {
                this.result = repository;
                this.accept(); 
            } else {
                this.isTesting = false;
                this.render();
            }

        } catch (error: any) {
            console.error("Connection Test Failed:", error);
            if (error.message === 'Failed to fetch' || (error.message && error.message.includes('NetworkError'))) {
                this.errorMsg = nls.localize('rockit/dataRepository/serverUnreachable', 'Could not reach the server. Please check the Base URL and your network connection.');
            } else {
                this.errorMsg = error.message || nls.localize('rockit/dataRepository/connectionUnknownError', 'An unknown error occurred during connection testing.');
            }
            this.isTesting = false;
            this.render();
        }
    }

    private async handleCancel(): Promise<void> {
        const selectedProvider = this.providers.find(provider => provider.id === this.providerIdValue);
        if (
            !this.repoToEdit &&
            this.authenticationResult?.authenticated &&
            selectedProvider?.operations.disconnect &&
            this.providerService
        ) {
            const repository = this.repositoryDraft();
            if (repository) {
                try {
                    await this.providerService.executeForRepository(repository, 'disconnect', { repository });
                } catch (error) {
                    console.warn('Failed to clean up authentication for a cancelled repository connection.', error);
                }
            }
        }
        this.result = undefined;
        this.close();
    }

    private authenticationMode(provider?: RepositoryProviderRegistration): 'none' | 'apiKey' | 'provider' {
        return provider?.connection?.authentication || 'apiKey';
    }

    private repositoryDraft(): DataRepositoryConfig | undefined {
        const selectedProvider = this.providers.find(provider => provider.id === this.providerIdValue);
        if (!selectedProvider) {
            this.errorMsg = nls.localize('rockit/dataRepository/providerRequired', 'Repository Type is required.');
            return undefined;
        }
        const cleanBaseUrl = this.baseUrlValue.trim().replace(/\/+$/, '');
        try {
            const parsedUrl = new URL(cleanBaseUrl);
            if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('Invalid protocol');
        } catch {
            this.errorMsg = nls.localize('rockit/dataRepository/validBaseUrlRequired', 'Please enter a valid HTTP or HTTPS Base URL.');
            return undefined;
        }
        return {
            id: this.repositoryId,
            title: this.titleValue.trim() || selectedProvider.displayName,
            baseUrl: cleanBaseUrl,
            providerId: selectedProvider.id,
        };
    }

    private async handleAuthenticate(): Promise<void> {
        const repository = this.repositoryDraft();
        if (!repository || !this.providerService) {
            this.render();
            return;
        }
        this.isAuthenticating = true;
        this.errorMsg = null;
        this.render();
        try {
            const result = await this.providerService.executeForRepository<
                { repository: DataRepositoryConfig },
                RepositoryAuthenticationResult
            >(repository, 'authenticate', { repository });
            if (!result?.authenticated) {
                throw new Error(nls.localize('rockit/dataRepository/signInFailed', 'Repository sign-in did not complete.'));
            }
            this.authenticationResult = result;
        } catch (error: any) {
            this.errorMsg = error?.message || nls.localize('rockit/dataRepository/signInFailed', 'Repository sign-in did not complete.');
        } finally {
            this.isAuthenticating = false;
            this.render();
        }
    }

    private async refreshAuthenticationStatus(): Promise<void> {
        const selectedProvider = this.providers.find(provider => provider.id === this.providerIdValue);
        if (
            this.authenticationMode(selectedProvider) !== 'provider' ||
            !this.providerService
        ) return;
        const repository = this.repositoryDraft();
        if (!repository) return;
        try {
            this.authenticationResult = await this.providerService.executeForRepository<
                { repository: DataRepositoryConfig },
                RepositoryAuthenticationResult
            >(repository, 'authenticationStatus', { repository });
            this.errorMsg = null;
            this.render();
        } catch {
            // A disconnected provider may not have credentials yet. The explicit
            // sign-in action will surface actionable authentication errors.
        }
    }

    private async handleDisconnect(): Promise<void> {
        const repository = this.repositoryDraft();
        if (!repository || !this.providerService) {
            this.render();
            return;
        }
        this.isAuthenticating = true;
        this.errorMsg = null;
        this.render();
        try {
            await this.providerService.executeForRepository(repository, 'disconnect', { repository });
            this.authenticationResult = { authenticated: false };
        } catch (error: any) {
            this.errorMsg = error?.message || nls.localize('rockit/dataRepository/signOutFailed', 'Repository sign-out failed.');
        } finally {
            this.isAuthenticating = false;
            this.render();
        }
    }

    private async handleAutoDetect(): Promise<void> {
        const baseUrl = this.baseUrlValue.trim();
        if (!baseUrl || !this.providerService || this.isDetecting) return;

        try {
            const parsedUrl = new URL(baseUrl);
            if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('Invalid protocol');
        } catch {
            this.errorMsg = nls.localize(
                'rockit/dataRepository/validBaseUrlRequired',
                'Please enter a valid HTTP or HTTPS Base URL.'
            );
            this.render();
            return;
        }

        this.isDetecting = true;
        this.providerIdValue = '';
        this.authenticationResult = undefined;
        this.errorMsg = null;
        this.render();
        try {
            const detectionProviders = this.providers
                .map((provider, index) => ({ provider, index }))
                .filter(({ provider }) => Boolean(provider.operations.detect))
                .sort((left, right) =>
                    (right.provider.detectionPriority ?? 0) -
                    (left.provider.detectionPriority ?? 0) || left.index - right.index
                )
                .map(({ provider }) => provider);
            for (const provider of detectionProviders) {
                try {
                    const result = await this.providerService.execute<
                        { baseUrl: string },
                        RepositoryDetectionResult
                    >({
                        providerId: provider.id,
                        operation: 'detect',
                        input: { baseUrl: baseUrl.replace(/\/+$/, '') }
                    });
                    if (result?.supported === true) {
                        this.changeProvider(provider.id);
                        return;
                    }
                } catch (error) {
                    console.warn(`Repository provider '${provider.id}' could not identify the URL.`, error);
                }
            }

            const message = nls.localize(
                'rockit/dataRepository/typeNotDetected',
                'None of the installed repository providers could identify this URL.'
            );
            if (this.messageService) {
                void this.messageService.info(message);
            } else {
                this.errorMsg = message;
            }
        } finally {
            this.isDetecting = false;
            this.render();
        }
    }

    private changeProvider(providerId: string): void {
        this.providerIdValue = providerId;
        this.authenticationResult = undefined;
        this.render();
    }

    protected render(): void {
        if (!this.reactRoot) {
            this.reactRoot = createRoot(this.contentNode);
        }
        const selectedProviderAvailable = this.providers.some(
            provider => provider.id === this.providerIdValue
        );
        const selectedProvider = this.providers.find(provider => provider.id === this.providerIdValue);
        const authentication = this.authenticationMode(selectedProvider);
        const providerAvailabilityMessage = this.providers.length === 0
            ? nls.localize(
                'rockit/dataRepository/noProvidersInstalledMessage',
                'No repository provider extensions are installed. Install one from the Extensions view before saving this connection.'
            )
            : this.providerIdValue && !selectedProviderAvailable
                ? nls.localize(
                    'rockit/dataRepository/configuredProviderUnavailable',
                    'The configured repository type is unavailable. Install its provider extension or select another repository type.'
                )
                : undefined;
        const saveDisabledReason = this.isTesting
            ? nls.localize(
                'rockit/dataRepository/connectionBeingVerified',
                'The repository connection is being verified.'
            )
            : this.isDetecting
                ? nls.localize(
                    'rockit/dataRepository/typeBeingDetected',
                    'The repository type is being detected.'
                )
            : this.providers.length === 0
                ? nls.localize(
                    'rockit/dataRepository/installProviderBeforeSaving',
                    'Install a repository provider extension before saving this connection.'
                )
                : !selectedProviderAvailable
                    ? nls.localize(
                        'rockit/dataRepository/selectProviderBeforeSaving',
                        'Select a repository type before saving this connection.'
                    )
                    : undefined;

        this.reactRoot.render(
            <div className="data-repo-config">
                <div className="data-repo-config__content">
                    
                    <div className="data-repo-config__header">
                        <div className="data-repo-config__icon-wrapper">
                            <DnsIcon style={{ color: 'var(--theia-textLink-foreground)', fontSize: '24px' }} />
                        </div>
                        <div>
                            <div className="data-repo-config__title">
                                {this.repoToEdit
                                    ? nls.localize('rockit/dataRepository/editConnection', 'Edit Connection')
                                    : nls.localize('rockit/dataRepository/newConnection', 'New Connection')}
                            </div>
                            <div className="data-repo-config__description">
                                {nls.localize('rockit/dataRepository/configureConnection', 'Configure connection details for a remote data repository.')}
                            </div>
                        </div>
                    </div>

                    {this.errorMsg && (
                        <div className="data-repo-config__error">
                            <ErrorOutlineIcon fontSize="small" />
                            <span><strong>{nls.localize('rockit/dataRepository/error', 'Error')}:</strong> {this.errorMsg}</span>
                        </div>
                    )}

                    {providerAvailabilityMessage && (
                        <div className="data-repo-config__error" role="alert">
                            <ErrorOutlineIcon fontSize="small" />
                            <span>
                                <strong>{nls.localize('rockit/dataRepository/actionRequired', 'Action required')}:</strong>{' '}
                                {providerAvailabilityMessage}
                            </span>
                        </div>
                    )}

                    <div className="data-repo-config__form">
                        
                        <div>
                            <label className="data-repo-config__label">{nls.localize('rockit/dataRepository/displayName', 'Name (Display)')}</label>
                            <input
                                className="theia-input data-repo-config__input"
                                value={this.titleValue}
                                onChange={(e) => { this.titleValue = e.target.value; this.render(); }}
                                disabled={this.isTesting || this.isDetecting}
                                placeholder={nls.localize('rockit/dataRepository/displayNamePlaceholder', 'e.g. ARP Research Data Repository')}
                                autoFocus
                            />
                        </div>

                        <div>
                            <label className="data-repo-config__label">
                                <LinkIcon style={{ fontSize: '16px', opacity: 0.7 }}/> {nls.localize('rockit/dataRepository/baseUrl', 'Base URL')}
                            </label>
                            <div className="data-repo-config__base-url-row">
                                <input
                                    className="theia-input data-repo-config__input data-repo-config__base-url-input"
                                    placeholder="https://repo.researchdata.hu"
                                    value={this.baseUrlValue}
                                    disabled={this.isTesting || this.isDetecting}
                                    onChange={(e) => { this.baseUrlValue = e.target.value; this.render(); }}
                                />
                                <span
                                    className="data-repo-config__autodetect-tooltip"
                                    title={nls.localize(
                                        'rockit/dataRepository/autoDetectTooltip',
                                        'Ask the installed repository plugins to identify the repository type from this Base URL.'
                                    )}
                                >
                                    <button
                                        className="theia-button main data-repo-config__autodetect-btn"
                                        disabled={!this.baseUrlValue.trim() || this.isTesting || this.isDetecting}
                                        onClick={() => void this.handleAutoDetect()}
                                    >
                                        {this.isDetecting && <i className="codicon codicon-loading codicon-modifier-spin" />}
                                        {this.isDetecting
                                            ? nls.localize('rockit/dataRepository/detecting', 'Detecting...')
                                            : nls.localize('rockit/dataRepository/autoDetect', 'Autodetect')}
                                    </button>
                                </span>
                            </div>
                        </div>

                        <div>
                            <label className="data-repo-config__label">
                                {nls.localize('rockit/dataRepository/providerType', 'Repository Type')}
                            </label>
                            <select
                                className="theia-select data-repo-config__input"
                                value={selectedProviderAvailable ? this.providerIdValue : ''}
                                disabled={this.isTesting || this.isDetecting || this.providers.length === 0}
                                onChange={(event) => this.changeProvider(event.target.value)}
                            >
                                <option value="" disabled>
                                    {this.providers.length === 0
                                        ? nls.localize(
                                            'rockit/dataRepository/noProvidersInstalled',
                                            'No repository types installed'
                                        )
                                        : nls.localize(
                                            'rockit/dataRepository/selectProvider',
                                            'Select a repository type'
                                        )}
                                </option>
                                {this.providers.map(provider => (
                                    <option key={provider.id} value={provider.id}>
                                        {provider.displayName}
                                    </option>
                                ))}
                            </select>
                        </div>

                        {authentication === 'apiKey' && <div>
                            <label className="data-repo-config__label">
                                <VpnKeyIcon style={{ fontSize: '16px', opacity: 0.7 }}/> {nls.localize('rockit/dataRepository/apiToken', 'API Token')}
                            </label>
                            <div className="data-repo-config__api-key-wrapper">
                                <div className="data-repo-config__input-icon-wrapper">
                                    <input 
                                        className="theia-input data-repo-config__input data-repo-config__input--password" 
                                        type={this.showKey ? "text" : "password"}
                                        value={this.isEditingKey ? this.apiKeyValue : '••••••••••••••••'}
                                        onChange={(e) => { this.apiKeyValue = e.target.value; this.render(); }}
                                        disabled={!this.isEditingKey || this.isTesting || this.isDetecting}
                                        placeholder={this.isEditingKey
                                            ? nls.localize('rockit/dataRepository/pasteToken', 'Paste API Token here')
                                            : nls.localize('rockit/dataRepository/storedSecurely', 'Stored securely')}
                                    />
                                    {this.isEditingKey && (
                                        <div className="data-repo-config__visibility-toggle">
                                            <IconButton 
                                                size="small" 
                                                onClick={() => { this.showKey = !this.showKey; this.render(); }}
                                                disabled={this.isTesting || this.isDetecting}
                                                style={{ color: 'var(--theia-foreground)', opacity: 0.7 }}
                                                title={this.showKey
                                                    ? nls.localize('rockit/dataRepository/hideToken', 'Hide API Token')
                                                    : nls.localize('rockit/dataRepository/showToken', 'Show API Token')}
                                            >
                                                {this.showKey ? <VisibilityOff fontSize="small" /> : <Visibility fontSize="small" />}
                                            </IconButton>
                                        </div>
                                    )}
                                </div>
                                {!this.isEditingKey && (
                                    <button 
                                        className="theia-button secondary data-repo-config__change-btn"
                                        disabled={this.isTesting || this.isDetecting}
                                        onClick={() => { 
                                            this.isEditingKey = true; 
                                            this.apiKeyValue = ''; 
                                            this.render(); 
                                        }}
                                    >
                                        {nls.localize('rockit/dataRepository/change', 'Change')}
                                    </button>
                                )}
                            </div>
                        </div>}

                        {authentication === 'provider' && selectedProvider && <div>
                            <label className="data-repo-config__label">
                                <VpnKeyIcon style={{ fontSize: '16px', opacity: 0.7 }}/>{' '}
                                {localizeRepositoryText(selectedProvider.connection?.authenticationLabel) ||
                                    nls.localize('rockit/dataRepository/accountAuthentication', 'Repository Account')}
                            </label>
                            <div className="data-repo-config__provider-authentication">
                                <div className="data-repo-config__provider-authentication-details">
                                    <div className="data-repo-config__field-hint">
                                        {localizeRepositoryText(selectedProvider.connection?.authenticationDescription) || nls.localize(
                                            'rockit/dataRepository/providerAuthenticationHint',
                                            'Sign-in and credential renewal are managed securely by the repository provider.'
                                        )}
                                    </div>
                                    {this.authenticationResult && <div
                                        className={`data-repo-config__authentication-status data-repo-config__authentication-status--${this.authenticationResult.authenticated ? 'connected' : 'disconnected'}`}
                                    >
                                        {this.authenticationResult.authenticated
                                            ? this.authenticationResult.accountLabel
                                                ? nls.localize(
                                                    'rockit/dataRepository/signedInAccount',
                                                    'Signed in as {0}',
                                                    this.authenticationResult.accountLabel
                                                )
                                                : nls.localize('rockit/dataRepository/signedIn', 'Signed in')
                                            : nls.localize('rockit/dataRepository/notSignedIn', 'Not signed in')}
                                    </div>}
                                    {this.authenticationResult?.authenticated && <div
                                        className="data-repo-config__authentication-refresh-note"
                                    >
                                        {nls.localize(
                                            'rockit/dataRepository/accessTokenAutomaticRefresh',
                                            'RocKIT refreshes the access token automatically.',
                                        )}
                                    </div>}
                                </div>
                                <button
                                    className="theia-button data-repo-config__change-btn data-repo-config__auth-btn data-repo-config__auth-btn--connect"
                                    disabled={this.isTesting || this.isAuthenticating || this.isDetecting}
                                    onClick={() => void this.handleAuthenticate()}
                                >
                                    {this.isAuthenticating
                                        ? nls.localize('rockit/dataRepository/signingIn', 'Signing in...')
                                        : this.authenticationResult?.authenticated
                                            ? nls.localize('rockit/dataRepository/reconnect', 'Reconnect')
                                            : nls.localize('rockit/dataRepository/signIn', 'Sign in')}
                                </button>
                                {this.authenticationResult?.authenticated && selectedProvider.operations.disconnect && <button
                                    className="theia-button data-repo-config__change-btn data-repo-config__auth-btn data-repo-config__auth-btn--disconnect"
                                    disabled={this.isTesting || this.isAuthenticating || this.isDetecting}
                                    onClick={() => void this.handleDisconnect()}
                                >
                                    {nls.localize('rockit/dataRepository/signOut', 'Sign out')}
                                </button>}
                            </div>
                        </div>}
                    </div>
                </div>

                <div className="data-repo-config__footer">
                    <button 
                        className="theia-button secondary data-repo-config__btn-cancel"
                        onClick={() => void this.handleCancel()}
                        disabled={this.isTesting || this.isDetecting || this.isAuthenticating}
                    >
                        {nls.localize('rockit/common/cancel', 'Cancel')}
                    </button>
                    <span
                        className={`data-repo-config__save-tooltip${
                            saveDisabledReason ? ' data-repo-config__save-tooltip--disabled' : ''
                        }`}
                        title={saveDisabledReason}
                    >
                        <button
                            className="theia-button main data-repo-config__btn-save"
                            onClick={() => this.handleSaveAttempt()}
                            disabled={!!saveDisabledReason}
                        >
                            {this.isTesting && <i className="codicon codicon-loading codicon-modifier-spin" style={{ marginRight: '6px' }} />}
                            {this.isTesting
                                ? nls.localize('rockit/dataRepository/verifying', 'Verifying...')
                                : nls.localize('rockit/dataRepository/save', 'Save')}
                        </button>
                    </span>
                </div>
            </div>
        );
    }

    protected onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.render();
        void this.refreshAuthenticationStatus();
    }

    protected onBeforeDetach(msg: Message): void {
        if (this.reactRoot) {
            this.reactRoot.unmount();
            this.reactRoot = undefined;
        }
        super.onBeforeDetach(msg);
    }
}

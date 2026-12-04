// ******************************************************************************************
// Copyright (C) 2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import type { URI } from '@theia/core/lib/common/uri'
import { inject, injectable } from '@theia/core/shared/inversify'
import { FileService } from '@theia/filesystem/lib/browser/file-service'
import { readUtf8TextFile, writeUtf8TextFile } from 'rockit-common/lib/browser'
import { ROCKIT_IGNORE_DIR } from 'rockit-common/lib/common/ro-crate-technical-files'
import { GlobalEntityLibraryStore } from './global-entity-library-store'

const SETTINGS_FILE = 'global-entity-settings.json'

@injectable()
export class GlobalEntityImportSettings {
    @inject(FileService)
    protected readonly fileService: FileService

    @inject(GlobalEntityLibraryStore)
    protected readonly libraryStore: GlobalEntityLibraryStore

    async load(root: URI): Promise<boolean | undefined> {
        const uri = root.resolve(ROCKIT_IGNORE_DIR).resolve(SETTINGS_FILE)
        if (!await this.fileService.exists(uri)) return undefined
        const content = await readUtf8TextFile(this.fileService, uri)
        let enabled: unknown
        try {
            enabled = JSON.parse(content)?.autoImportGlobalEntities
        } catch {
            return undefined
        }
        if (enabled === false) return false
        if (enabled === true && await this.fileService.exists(await this.getConsentUri(root))) {
            return true
        }
        return undefined
    }

    async save(root: URI, enabled: boolean): Promise<void> {
        const directory = root.resolve(ROCKIT_IGNORE_DIR)
        const consentUri = await this.getConsentUri(root)
        if (!enabled && await this.fileService.exists(consentUri)) {
            await this.fileService.delete(consentUri)
        }
        if (!await this.fileService.exists(directory)) {
            await this.fileService.createFolder(directory, { fromUserGesture: false })
        }
        await writeUtf8TextFile(
            this.fileService,
            directory.resolve(SETTINGS_FILE),
            `${JSON.stringify({ autoImportGlobalEntities: enabled }, null, 2)}\n`,
        )
        if (enabled) {
            if (!await this.fileService.exists(consentUri.parent)) {
                await this.fileService.createFolder(consentUri.parent, { fromUserGesture: false })
            }
            await writeUtf8TextFile(this.fileService, consentUri, 'true\n')
        }
    }

    private async getConsentUri(root: URI): Promise<URI> {
        // A settings file shipped with a crate cannot grant consent on this installation.
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(root.toString()))
        const key = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
        return (await this.libraryStore.getStorageRoot()).resolve('global-entity-consent').resolve(key)
    }
}

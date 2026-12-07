// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { CommandService } from '@theia/core/lib/common/command'
import { MessageService } from '@theia/core/lib/common/message-service'
import { ConfirmDialog, DialogError } from '@theia/core/lib/browser/dialogs'
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog'
import type { URI } from '@theia/core/lib/common/uri'
import { injectable } from '@theia/core/shared/inversify'
import type { FileService } from '@theia/filesystem/lib/browser/file-service'
import { WorkspaceCommands } from '@theia/workspace/lib/browser'
import type { WorkspaceService } from '@theia/workspace/lib/browser'
import {
  createDefaultRoCrateWorkspace,
  RoCrateHtmlGenerator,
  type DefaultRoCrateWorkspaceAdapter,
  writeUtf8TextFile,
} from 'rockit-common/lib/browser'
import {
  RO_CRATE_APPROVAL_FILE,
  RO_CRATE_APPROVAL_FILE_NAME,
} from 'rockit-common/lib/common/ro-crate-technical-files'
import type * as React from 'react'
import { Message } from '@lumino/messaging'
import { nls } from '@theia/core/lib/common/nls'

export interface RoCrateGenerationOptions {
  structuralError?: boolean
  beforeGenerate?: () => Promise<void>
  beforeWrite?: () => Promise<void>
}
import './ro-crate-dialog.css'

@injectable()
export class ROCrateDialog extends ReactDialog<string> {
  protected closeRoCrateButton?: HTMLButtonElement
  protected generating = false
  protected confirming = false
  protected scannedFileCount = 0

  constructor(
    protected readonly workspaceService: WorkspaceService,
    protected readonly fileService: FileService,
    protected readonly roCrateHtmlGenerator: RoCrateHtmlGenerator,
    protected readonly commandService: CommandService,
    protected readonly messageService: MessageService,
    protected readonly jsonExists: boolean = true,
    protected readonly generationOptions: RoCrateGenerationOptions = {},
  ) {
    super({
      title: generationOptions.structuralError
        ? nls.localize('rockit/appState/recovery/structuralTitle', 'Incomplete RO-Crate metadata')
        : jsonExists
        ? nls.localize(
            'rockit/appState/recovery/invalidTitle',
            'Invalid ro-crate-metadata.json',
          )
        : nls.localize(
            'rockit/appState/recovery/missingTitle',
            'ro-crate-metadata.json Not Found',
          ),
    })
    this.title.closable = false
    this.appendAcceptButton(
      this.jsonExists
        ? nls.localize(
            'rockit/appState/recovery/generateValid',
            'Generate valid JSON file',
          )
        : nls.localize('rockit/appState/recovery/generate', 'Generate JSON file'),
    )
    this.closeRoCrateButton = this.appendButton(
      nls.localize('rockit/appState/recovery/close', 'Close RO-Crate'),
      false,
    )
  }

  get value(): string {
    return ''
  }

  protected get overwriteWarning(): string {
    return nls.localize(
      'rockit/appState/recovery/overwriteWarning',
      'Generating a new ro-crate-metadata.json overwrites any existing file. All previous content will be lost.',
    )
  }

  protected render(): React.ReactNode {
    return (
      <div style={{ padding: '20px', maxWidth: '450px' }}>
        <div className="ro-crate-recovery-warning" role="alert">
          <i
            className="fa fa-exclamation-triangle ro-crate-recovery-warning__icon"
            aria-hidden="true"
          />
          <div>
            <div className="ro-crate-recovery-warning__title">
              {nls.localize(
                'rockit/appState/recovery/warningTitle',
                'Existing metadata will be replaced',
              )}
            </div>
            <div className="ro-crate-recovery-warning__description">
              {this.overwriteWarning}
            </div>
          </div>
        </div>
        <div
          style={{
            marginBottom: '20px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <i
            className="fa fa-exclamation-triangle"
            style={{ color: '#d9534f', fontSize: '24px' }}
          ></i>
          <span style={{ fontWeight: 'bold', fontSize: '14px' }}>
            {this.generationOptions.structuralError
              ? nls.localize('rockit/appState/recovery/structuralHeading', 'Structural metadata error')
              : this.jsonExists
              ? nls.localize(
                  'rockit/appState/recovery/parsingError',
                  'Critical Parsing Error',
                )
              : nls.localize('rockit/appState/recovery/fileNotFound', 'File Not Found')}
          </span>
        </div>

        <p>
          {this.generationOptions.structuralError ? (
            <>{nls.localize(
              'rockit/appState/recovery/structuralDescription',
              'The metadata is missing required RO-Crate structure.',
            )}</>
          ) : this.jsonExists ? (
            <>
              {nls.localize(
                'rockit/appState/recovery/invalidDescription',
                'The ro-crate-metadata.json file is invalid or cannot be parsed.',
              )}
            </>
          ) : (
            <>
              {nls.localize(
                'rockit/appState/recovery/missingDescription',
                'No ro-crate-metadata.json was found in this workspace.',
              )}
            </>
          )}
        </p>
        <p style={{ fontSize: '0.9em', color: '#888' }}>
          {nls.localize(
            'rockit/appState/recovery/question',
            'Would you like to generate a new default metadata file based on the current workspace files?',
          )}
        </p>
      </div>
    )
  }

  protected async accept(): Promise<void> {
    if (this.generating || this.confirming) {
      return
    }

    this.confirming = true
    try {
      const confirmed = await new ConfirmDialog({
        title: nls.localize(
          'rockit/appState/recovery/confirmTitle',
          'Confirm metadata generation',
        ),
        maxWidth: 500,
        msg: this.createConfirmationMessage(),
        ok: nls.localize('rockit/appState/recovery/confirmGenerate', 'Confirm'),
        cancel: nls.localizeByDefault('Cancel'),
      }).open()
      if (confirmed !== true) {
        return
      }
    } finally {
      this.confirming = false
    }

    this.generating = true
    this.scannedFileCount = 0
    this.setGenerationControls(true)
    this.setErrorMessage('')

    try {
      await this.createDefaultCrate()
      await super.accept()
    } catch (err) {
      console.error('Failed to generate RO-Crate:', err)
      this.setErrorMessage(
        nls.localize(
          'rockit/appState/recovery/generationFailed',
          'Could not generate a new RO-Crate: {0}',
          this.getErrorMessage(err),
        ),
      )
      if (this.acceptButton) {
        this.acceptButton.disabled = false
      }
    } finally {
      this.generating = false
      this.setGenerationControls(false)
    }
  }

  protected createConfirmationMessage(): HTMLElement {
    const message = this.node.ownerDocument.createElement('div')
    message.className = 'ro-crate-generation-confirm'
    const icon = this.node.ownerDocument.createElement('i')
    icon.className = 'fa fa-file-text-o ro-crate-generation-confirm__icon'
    icon.setAttribute('aria-hidden', 'true')
    const content = this.node.ownerDocument.createElement('div')
    const question = this.node.ownerDocument.createElement('h3')
    question.textContent = nls.localize(
      'rockit/appState/recovery/confirmQuestion',
      'Are you sure you want to generate a new metadata file?',
    )
    const description = this.node.ownerDocument.createElement('p')
    description.textContent = nls.localize(
      'rockit/appState/recovery/confirmDescription',
      'This will replace any existing ro-crate-metadata.json file. Its previous content will be permanently lost.',
    )
    content.append(question, description)
    message.append(icon, content)
    return message
  }

  protected async dismiss(): Promise<void> {
    await this.commandService.executeCommand(WorkspaceCommands.CLOSE.id)
    super.close()
  }

  protected override onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg)
    if (this.closeRoCrateButton) {
      this.addAction(
        this.closeRoCrateButton,
        () => {
          void this.dismiss()
        },
        'click',
      )
    }
  }

  protected async createDefaultCrate(): Promise<void> {
    const roots = this.workspaceService.tryGetRoots()
    if (!roots || roots.length === 0) {
      throw new Error(
        nls.localize('rockit/appState/recovery/noWorkspace', 'No workspace is open.'),
      )
    }

    const rootUri = roots[0].resource
    await this.generationOptions.beforeGenerate?.()
    await this.deleteStaleApprovalFiles(rootUri)

    const result = await createDefaultRoCrateWorkspace(
      this.createWorkspaceAdapter(rootUri),
    )
    const roCrate = result.crate

    const metadataUri = rootUri.resolve('ro-crate-metadata.json')
    const previewUri = rootUri.resolve('ro-crate-preview.html')
    if (result.ignoredFile) {
      const rockitUri = rootUri.resolve(result.ignoredFile.directoryPath)
      if (!(await this.fileService.exists(rockitUri))) {
        await this.fileService.createFolder(rockitUri)
      }
      await this.fileService.create(
        rootUri.resolve(result.ignoredFile.filePath),
        result.ignoredFile.payload,
        { overwrite: true },
      )
    }

    await this.generationOptions.beforeWrite?.()
    await writeUtf8TextFile(
      this.fileService,
      metadataUri,
      JSON.stringify(roCrate, null, 2),
    )
    await this.deleteStaleApprovalFiles(rootUri)

    try {
      const htmlContent = this.roCrateHtmlGenerator.generate(roCrate)
      await writeUtf8TextFile(this.fileService, previewUri, htmlContent)
    } catch (error) {
      console.warn('Failed to generate RO-Crate preview:', error)
      this.messageService.warn(
        nls.localize(
          'rockit/appState/recovery/previewTooLarge',
          'The new RO-Crate metadata was created successfully, but the HTML preview could not be generated because the crate is too large.',
        ),
      )
    }
  }

  protected async deleteStaleApprovalFiles(rootUri: URI): Promise<void> {
    const approvalUris = [
      rootUri.resolve(RO_CRATE_APPROVAL_FILE),
      rootUri.resolve(RO_CRATE_APPROVAL_FILE_NAME),
    ]

    for (const approvalUri of approvalUris) {
      try {
        if (await this.fileService.exists(approvalUri)) {
          await this.fileService.delete(approvalUri)
        }
      } catch (error) {
        console.warn('Failed to remove stale RO-Crate suggestion file:', error)
      }
    }
  }

  protected setGenerationControls(generating: boolean): void {
    if (this.acceptButton) {
      // Keep the primary-button appearance while making the running action inert.
      // Native `disabled` styling reduces contrast too much for the progress text.
      this.acceptButton.disabled = false
      this.acceptButton.setAttribute('aria-busy', `${generating}`)
      this.acceptButton.setAttribute('aria-disabled', `${generating}`)
      this.acceptButton.style.pointerEvents = generating ? 'none' : ''
      this.acceptButton.tabIndex = generating ? -1 : 0
      if (generating) {
        this.acceptButton.blur()
        this.updateGenerationProgress()
      } else {
        this.acceptButton.textContent = this.jsonExists
          ? nls.localize(
              'rockit/appState/recovery/generateValid',
              'Generate valid JSON file',
            )
          : nls.localize('rockit/appState/recovery/generate', 'Generate JSON file')
      }
    }
    if (this.closeRoCrateButton) {
      this.closeRoCrateButton.disabled = generating
    }
  }

  protected updateGenerationProgress(): void {
    if (this.acceptButton) {
      this.acceptButton.textContent = nls.localize(
        'rockit/appState/recovery/generating',
        'Generating metadata... {0} files processed',
        this.scannedFileCount.toLocaleString(),
      )
    }
  }

  protected override setErrorMessage(error: DialogError): void {
    super.setErrorMessage(error)
    if (this.generating && this.acceptButton) {
      // Validation normally owns the native disabled state. Interaction is
      // blocked by the inert running state instead, preserving button contrast.
      this.acceptButton.disabled = false
    }
  }

  protected getErrorMessage(error: unknown): string {
    if (error instanceof Error && error.message.trim()) {
      return error.message
    }
    return String(error)
  }

  protected createWorkspaceAdapter(rootUri: URI): DefaultRoCrateWorkspaceAdapter {
    const resolveRelative = (relativePath: string): URI =>
      relativePath ? rootUri.resolve(relativePath) : rootUri

    const relativePathFor = async (uri: URI): Promise<string> =>
      (await this.workspaceService.getWorkspaceRelativePath(uri)) ?? ''

    return {
      rootName: rootUri.path.base,
      listChildren: async (relativeDirectoryPath: string) => {
        const directoryUri = resolveRelative(relativeDirectoryPath)
        const fileStat = await this.fileService.resolve(directoryUri, {
          resolveMetadata: true,
        })
        const children = fileStat.children ?? []
        return Promise.all(
          children.map(async (child) => ({
            name: child.name,
            relativePath: await relativePathFor(child.resource),
            kind: child.isDirectory ? ('directory' as const) : ('file' as const),
            size: child.size,
            mtimeMs: child.mtime,
          })),
        )
      },
      onFileScanned: () => {
        this.scannedFileCount += 1
        this.updateGenerationProgress()
      },
      readTextFile: async (relativeFilePath: string) => {
        try {
          const uri = resolveRelative(relativeFilePath)
          if (!(await this.fileService.exists(uri))) {
            return undefined
          }
          const content = await this.fileService.read(uri)
          return `${content.value ?? ''}`
        } catch {
          return undefined
        }
      },
    }
  }
}

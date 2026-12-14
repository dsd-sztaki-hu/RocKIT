// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { matchesExportRepository } from './services/export-log'
import {
  BaseWidget,
  Message,
  OpenerService,
  StatefulWidget,
  open,
} from '@theia/core/lib/browser'
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs'
import { ApplicationServer } from '@theia/core/lib/common/application-protocol'
import { DisposableCollection } from '@theia/core/lib/common/disposable'
import { MessageService } from '@theia/core/lib/common/message-service'
import { nls } from '@theia/core/lib/common/nls'
import URI from '@theia/core/lib/common/uri'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import { RoCrateLoaderContribution } from 'app-state/lib/browser/state/ro-crate-loader'
import { inject, injectable } from 'inversify'
import * as React from 'react'
import { createRoot, Root } from 'react-dom/client'
import { WorkspaceService } from '@theia/workspace/lib/browser'
import {
  buildDocumentationUrl,
  ROCKIT_DOCUMENTATION_PAGES,
} from 'rockit-common/lib/browser'
import { ArpRoCrateImportDialog } from './components/arp-ro-crate-import-dialog'
import { ArpRoCrateValidationErrorsDialog } from './components/arp-ro-crate-validation-errors-dialog'
import { DataRepositoryConfigDialog } from './components/data-repository-config-dialog'
import { DataRepositoryDeleteDialog } from './components/data-repository-delete-dialog'
import {
  DataRepositoryExportDeleteDialog,
  DataRepositoryExportDeleteErrorDialog,
  ExportDeleteAction,
} from './components/data-repository-export-delete-dialog'
import { DataRepositorySelectorDialog } from './components/data-repository-selector-dialog'
import { DataRepositoryExportRecordDialog } from './components/data-repository-export-record-dialog'
import { DataRepositoryTable } from './components/data-repository-table'
import { DataRepositoryToolbar } from './components/data-repository-toolbar'
import { DataverseCollectionBrowserDialog } from './components/dataverse-collection-browser-dialog'
import { NativeDataverseDatasetMetadataDialog } from './components/native-dataverse-dataset-metadata-dialog'
import { RepositorySyncOptionsDialog } from './components/repository-sync-options-dialog'
import { RepositoryRequiredMetadataDialog } from './components/repository-required-metadata-dialog'
import {
  RepositoryMetadataPromptField,
  RepositoryOperation,
  localizeRepositoryText,
} from './repository-provider-registry'
import { RepositoryProviderService } from './repository-provider-service'
import { CrosswalkRegistry } from 'crosswalk-manager/lib/browser/crosswalk-registry'
import { buildZenodoMetadataFromCrosswalk } from 'crosswalk-manager/lib/browser/zenodo-crosswalk-engine'
import type { CrosswalkRegistryEntry } from 'crosswalk-manager/lib/browser/crosswalk-manager-types'
import {
  ArpRoCrateExportService,
  ArpRoCrateValidationError,
  ArpProviderCreateResult,
  ArpProviderCreateValidationResult,
} from './services/arp-ro-crate-export-service'
import {
  ArpProviderImportDownload,
  ArpRoCrateImportService,
} from './services/arp-ro-crate-import-service'
import {
  ArpRoCrateLinkService,
  DataverseProviderLinkSnapshot,
} from './services/arp-ro-crate-link-service'
import { DataRepositoryExportDeleteService } from './services/data-repository-export-delete-service'
import { DataRepositoryExportRecordService } from './services/data-repository-export-record-service'
import { DataRepositoryStoreService } from './services/data-repository-store-service'
import {
  DataverseProviderCreateResult,
  NativeDataverseExportService,
} from './services/native-dataverse-export-service'
import {
  DataverseProviderImportDownload,
  NativeDataverseImportService,
} from './services/native-dataverse-import-service'
import type {
  DataRepositorySelection,
  RepositorySyncMode,
} from './types'
import { DataRepositoryConfig, DataRepositoryExportTarget } from './types'
import { invenioExportFormDefaults } from './services/invenio-export-form-defaults'
import './styles/index.css'

export const DATA_REPOSITORY_MANAGER_WIDGET_ID = 'data-repository-manager:widget'
export const DATA_REPOSITORY_MANAGER_LABEL = nls.localize(
  'rockit/dataRepository/title',
  'Data Repository Manager',
)

@injectable()
export class DataRepositoryManagerWidget extends BaseWidget implements StatefulWidget {
  static readonly ID = DATA_REPOSITORY_MANAGER_WIDGET_ID
  static readonly LABEL = DATA_REPOSITORY_MANAGER_LABEL

  private reactRoot: Root | undefined
  protected repositories: DataRepositoryConfig[] = []
  protected isLoading = true
  protected selectedKeys: React.Key[] = []
  protected recentArpValidationError: ArpRoCrateValidationError | undefined
  protected readonly disposables = new DisposableCollection()

  @inject(DataRepositoryExportRecordService)
  protected readonly exportRecordService: DataRepositoryExportRecordService

  constructor(
    @inject(MessageService) protected readonly messageService: MessageService,
    @inject(DataRepositoryStoreService)
    protected readonly storeService: DataRepositoryStoreService,
    @inject(DataRepositoryExportDeleteService)
    protected readonly exportDeleteService: DataRepositoryExportDeleteService,
    @inject(NativeDataverseExportService)
    protected readonly nativeExportService: NativeDataverseExportService,
    @inject(ArpRoCrateExportService)
    protected readonly arpExportService: ArpRoCrateExportService,
    @inject(ArpRoCrateImportService)
    protected readonly arpImportService: ArpRoCrateImportService,
    @inject(ArpRoCrateLinkService)
    protected readonly arpLinkService: ArpRoCrateLinkService,
    @inject(NativeDataverseImportService)
    protected readonly nativeImportService: NativeDataverseImportService,
    @inject(AppStateService)
    protected readonly appStateService: AppStateService,
    @inject(RoCrateLoaderContribution)
    protected readonly roCrateLoader: RoCrateLoaderContribution,
    @inject(OpenerService)
    protected readonly openerService: OpenerService,
    @inject(ApplicationServer)
    protected readonly applicationServer: ApplicationServer,
    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService,
    @inject(RepositoryProviderService)
    protected readonly providerService: RepositoryProviderService,
    @inject(CrosswalkRegistry)
    protected readonly crosswalkRegistryService: CrosswalkRegistry,
  ) {
    super()
    this.id = DATA_REPOSITORY_MANAGER_WIDGET_ID
    this.title.label = DATA_REPOSITORY_MANAGER_LABEL
    this.title.caption = DATA_REPOSITORY_MANAGER_LABEL
    this.title.closable = true
    this.title.iconClass = 'fa fa-database'

    this.disposables.push(this.storeService.onDidChange(() => this.loadData()))
  }

  protected async loadData() {
    this.isLoading = true
    this.selectedKeys = [] // Reset selection on load
    this.update()
    try {
      this.repositories = await this.storeService.loadRepositories()
    } catch (e) {
      console.error(e)
    } finally {
      this.isLoading = false
      this.update()
    }
  }

  protected showTargetNotification(
    message: string,
    target: string,
    timeout: number,
  ): void {
    const targetUrl = this.externalTargetUrl(target)
    if (!targetUrl) {
      void this.messageService.info(message, { timeout })
      return
    }
    const openDataset = nls.localize('rockit/dataRepository/openDataset', 'Open dataset')
    void this.messageService
      .info(message, { timeout }, openDataset)
      .then((action) => {
        if (action === openDataset) {
          return open(this.openerService, new URI(targetUrl), { openExternalApp: true })
        }
        return undefined
      })
      .catch((error) =>
        console.error(`Failed to open dataset URL '${targetUrl}'.`, error),
      )
  }

  protected externalTargetUrl(target: string): string | undefined {
    const trimmed = target.trim()
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed
    }
    if (/^hdl:/i.test(trimmed)) {
      return `https://hdl.handle.net/${trimmed.slice('hdl:'.length)}`
    }
    if (/^[^\s/:]+(?:\.[^\s/:]+)*\/\S+$/.test(trimmed)) {
      return `https://hdl.handle.net/${trimmed}`
    }
    return undefined
  }

  protected handleSelectionChange = (keys: React.Key[]) => {
    this.selectedKeys = keys
    this.update() // Trigger React re-render
  }

  protected handleImport = () => {
    void this.handleImportFromRemote()
  }

  public async handleImportFromRemote(
    repositorySelection?: DataRepositorySelection,
  ): Promise<void> {
    if (!repositorySelection) {
      const repositories = await this.storeService.loadRepositories()
      this.repositories = repositories
      this.update()

      const selector = new DataRepositorySelectorDialog(
        repositories,
        this.storeService,
        this.providerService,
        this.hasOpenWorkspace(),
      )
      repositorySelection = await selector.open()
      if (!repositorySelection) {
        return
      }
    }

    const selectedRepo = repositorySelection.repository
    if (!selectedRepo) {
      return
    }
    if (!selectedRepo.providerId) {
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/providerNotConfigured',
          "Repository '{0}' does not have a repository provider selected.",
          selectedRepo.title,
        ),
      )
      return
    }
    const provider = this.providerService.getProviderForRepository(selectedRepo)
    const importInput = provider?.importInput
    const importDialog = new ArpRoCrateImportDialog({
      title: localizeRepositoryText(importInput?.title) ?? nls.localize(
        'rockit/dataRepository/importRepositoryRecord', 'Import Repository Record'),
      description: localizeRepositoryText(importInput?.description) ?? nls.localize(
        'rockit/dataRepository/importRepositoryRecordDescription',
        'Enter the URL of the remote repository record to import.'),
      placeholder: importInput?.placeholder,
      fieldLabel: localizeRepositoryText(importInput?.fieldLabel) ?? nls.localize(
        'rockit/dataRepository/recordUrl', 'Record URL'),
    })
    const importDialogInput = await importDialog.open()
    if (!importDialogInput) return
    if (selectedRepo.providerId === 'arp') {
      await this.handlePluginArpImport(selectedRepo, importDialogInput.datasetUrl)
    } else if (selectedRepo.providerId === 'dataverse') {
      await this.handlePluginDataverseImport(selectedRepo, importDialogInput.datasetUrl)
    } else if (selectedRepo.providerId === 'invenio') {
      const crosswalkId = await this.selectCrosswalkForImport(selectedRepo)
      if (crosswalkId === undefined) return
      await this.executePluginRepositoryOperation(selectedRepo, 'import', {
        repository: selectedRepo,
        recordUrl: importDialogInput.datasetUrl,
        ...(crosswalkId ? { crosswalkId } : {}),
      })
    } else {
      await this.executePluginRepositoryOperation(selectedRepo, 'import', {
        repository: selectedRepo,
        recordUrl: importDialogInput.datasetUrl,
      })
    }
  }

  public async handleLinkLocalToRemote(): Promise<void> {
    const repositories = await this.storeService.loadRepositories()
    this.repositories = repositories
    this.update()

    const linkDialog = new ArpRoCrateImportDialog({
      title: nls.localize(
        'rockit/dataRepository/linkLocalTitle',
        'Link Local Dataset To Remote',
      ),
      description: nls.localize(
        'rockit/dataRepository/linkLocalDescription',
        'Paste the dataset’s URL from the repository website to link it to this local RO-Crate. If multiple accounts are configured for that repository, you will be asked which one to use.',
      ),
      fieldLabel: nls.localize('rockit/dataRepository/datasetUrl', 'Dataset URL'),
      requireRepositoryUrl: true,
      placeholder: '',
    })
    const linkInput = await linkDialog.open()
    if (!linkInput) {
      return
    }

    try {
      const matchingRepositories = this.findRepositoriesFromDatasetUrl(
        repositories,
        linkInput.datasetUrl,
      )
      if (matchingRepositories.length === 0) {
        throw new Error(nls.localize(
          'rockit/dataRepository/noMatchingRepository',
          'No registered repository matches this dataset URL. Add the repository in Data Repository Manager, then try linking again.',
        ))
      }
      let selectedRepo = matchingRepositories[0]
      if (matchingRepositories.length > 1) {
        const selector = new DataRepositorySelectorDialog(
          matchingRepositories,
          this.storeService,
          this.providerService,
          this.hasOpenWorkspace(),
          {},
          undefined,
          undefined,
          undefined,
          'link',
          repository => this.findRepositoriesFromDatasetUrl([repository], linkInput.datasetUrl).length > 0,
        )
        const repositorySelection = await selector.open()
        if (!repositorySelection || !repositorySelection.repository) {
          return
        }
        selectedRepo = repositorySelection.repository
      }
      if (!selectedRepo.providerId) {
        this.messageService.error(
          nls.localize(
            'rockit/dataRepository/providerNotConfigured',
            "Repository '{0}' does not have a repository provider selected.",
            selectedRepo.title,
          ),
        )
        return
      }

      if (!this.providerService.supports(selectedRepo, 'link')) {
        throw new Error(nls.localize(
          'rockit/dataRepository/linkUnavailableNamed',
          "Repository '{0}' does not have an available provider that supports linking.",
          selectedRepo.title,
        ))
      }
      const previewProgress = this.providerService.beginOperationProgress(
        selectedRepo,
        'link',
        nls.localize(
          'rockit/dataRepository/checkingRemoteDataset',
          'Checking remote dataset in {0}...',
          selectedRepo.title,
        ),
      )
      let shouldContinue = true
      try {
        const preview =
          selectedRepo.providerId === 'dataverse'
            ? await this.arpLinkService.previewDataverseLinkWithProvider(
                selectedRepo,
                linkInput.datasetUrl,
                (input) =>
                  this.providerService.executeForRepository<
                    Record<string, unknown>,
                    DataverseProviderLinkSnapshot
                  >(selectedRepo, 'link', input),
              )
            : await this.providerService.executeForRepository<
                { repository: DataRepositoryConfig; datasetUrl: string; mode: 'preview' },
                {
                  localDatasetTitle?: string
                  remoteDatasetTitle?: string
                  titleMismatch: boolean
                }
              >(selectedRepo, 'link', {
                repository: selectedRepo,
                datasetUrl: linkInput.datasetUrl,
                mode: 'preview',
              })
        if (!preview) {
          throw new Error('The repository provider did not return a link preview.')
        }
        previewProgress.cancel()
        if (preview.titleMismatch) {
          shouldContinue =
            (await new ConfirmDialog({
              title: nls.localize(
                'rockit/dataRepository/titleMismatchTitle',
                'Dataset Title Mismatch',
              ),
              msg: nls.localize(
                'rockit/dataRepository/titleMismatchMessage',
                'The remote dataset title is different from the local RO-Crate title.\n\nLocal RO-Crate title: {0}\nRemote dataset title: {1}\n\nLinking the wrong dataset can cause future exports to update the wrong remote dataset. Continue?',
                preview.localDatasetTitle ||
                  nls.localize('rockit/dataRepository/missingValue', '(missing)'),
                preview.remoteDatasetTitle ||
                  nls.localize('rockit/dataRepository/missingValue', '(missing)'),
              ),
              ok: nls.localize('rockit/dataRepository/continue', 'Link Anyway'),
              cancel: nls.localize('rockit/common/cancel', 'Cancel'),
            }).open()) ?? false
        }
      } finally {
        previewProgress.cancel()
      }
      if (!shouldContinue) {
        return
      }
      const crosswalkId = await this.selectCrosswalkForUpload(selectedRepo)
      if (crosswalkId === undefined) return

      const progress = this.providerService.beginOperationProgress(
        selectedRepo,
        'link',
        nls.localize(
          'rockit/dataRepository/linkingLocalDataset',
          'Linking local dataset to {0}...',
          selectedRepo.title,
        ),
      )
      try {
        const result =
          selectedRepo.providerId === 'dataverse'
            ? await this.arpLinkService.linkDataverseWithProvider(
                selectedRepo,
                linkInput.datasetUrl,
                (input) =>
                  this.providerService.executeForRepository<
                    Record<string, unknown>,
                    DataverseProviderLinkSnapshot
                  >(selectedRepo, 'link', input),
                crosswalkId ?? undefined,
              )
            : await this.providerService.executeForRepository<
                { repository: DataRepositoryConfig; datasetUrl: string; mode: 'link'; crosswalkId?: string },
                {
                  target: string
                  mappedEntityCount: number
                  mappingFileName: string
                  unmappedEntityIds: string[]
                }
              >(selectedRepo, 'link', {
                repository: selectedRepo,
                datasetUrl: linkInput.datasetUrl,
                mode: 'link',
                ...(crosswalkId ? { crosswalkId } : {}),
              })
        if (!result) {
          throw new Error('The repository provider did not return a link result.')
        }
        this.showTargetNotification(
          nls.localize(
            'rockit/dataRepository/linkedLocalDataset',
            'Linked local dataset to {0}. Wrote {1} entity mapping(s) to .rockit/{2}.',
            result.target,
            result.mappedEntityCount,
            result.mappingFileName,
          ),
          result.target,
          10000,
        )
        if (result.unmappedEntityIds.length) {
          const previewLimit = 15
          const idPreview = result.unmappedEntityIds
            .slice(0, previewLimit)
            .map((id) => `- ${id.length > 80 ? `${id.slice(0, 77)}...` : id}`)
            .join('\n')
          const remainingCount = result.unmappedEntityIds.length - previewLimit
          this.messageService.warn(
            `${nls.localize(
              'rockit/dataRepository/linkUnmappedIds',
              'Remote link created, but {0} entity ID mapping(s) could not be inferred. Empty values were written to .rockit/{1}.',
              result.unmappedEntityIds.length,
              result.mappingFileName,
            )}\n${idPreview}${remainingCount > 0 ? `\n- ${nls.localize('rockit/dataRepository/andMore', '...and {0} more', remainingCount)}` : ''}`,
            { timeout: 10000 },
          )
        }
      } finally {
        progress.cancel()
      }
    } catch (error) {
      console.error('Remote dataset link failed:', error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/datasetLinkFailed',
          'Dataset link failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected handleExport = () => {
    this.handleExportToRemote()
  }

  public async offerInterruptedExportRecovery(): Promise<void> {
    if (!this.hasOpenWorkspace()) {
      return
    }
    const repositories = await this.storeService.loadRepositories()
    const targetsByRepository = await this.listAllExportTargets(repositories)
    for (const repository of repositories) {
      for (const target of targetsByRepository[repository.id] ?? []) {
        if (target.status !== 'cancelled') {
          continue
        }
        const resume = await new ConfirmDialog({
          title: nls.localize(
            'rockit/dataRepository/interruptedExport',
            'Interrupted export',
          ),
          msg: nls.localize(
            'rockit/dataRepository/resumeInterruptedExport',
            'The export to {0} was interrupted. Do you want to continue it?',
            target.datasetName || target.target,
          ),
          ok: nls.localize('rockit/dataRepository/continueExport', 'Continue'),
          cancel: nls.localize(
            'rockit/dataRepository/doNotContinueExport',
            'Do not continue',
          ),
        }).open()
        if (resume) {
          await this.handleExportToRemote({
            repository,
            exportTarget: target,
            action: 'export',
          })
        } else {
          const message = nls.localize(
            'rockit/dataRepository/userDeclinedExportRecovery',
            'User chose not to continue the interrupted export.',
          )
          if (repository.providerId === 'arp') {
            await this.arpExportService.markExportTargetFailed(target, message)
          } else if (repository.providerId === 'dataverse') {
            await this.nativeExportService.markExportTargetFailed(target, message)
          } else {
            await this.providerService.executeForRepository(
              repository,
              'markTargetFailed',
              { repository, exportTarget: target, message },
            )
          }
        }
      }
    }
  }

  public async handleRepositoryOperations(): Promise<void> {
    const repositories = await this.storeService.loadRepositories()
    this.repositories = repositories
    this.update()
    const hasWorkspace = this.hasOpenWorkspace()
    const exportTargetsByRepositoryId = hasWorkspace
      ? await this.listAllExportTargets(repositories)
      : {}

    const selector = new DataRepositorySelectorDialog(
      repositories,
      this.storeService,
      this.providerService,
      hasWorkspace,
      exportTargetsByRepositoryId,
      this.recentArpValidationError
        ? () => {
            void this.openRecentArpValidationResponse()
          }
        : undefined,
      async (repository, target, action) =>
        this.handleDeleteExportTarget(repository, target, action),
      async (_repository, target) => this.handleEditExportTarget(target),
    )
    const repositorySelection = await selector.open()
    if (!repositorySelection) {
      return
    }
    if (repositorySelection.action === 'link') {
      await this.handleLinkLocalToRemote()
      return
    }
    if (repositorySelection.action === 'import') {
      await this.handleImportFromRemote(repositorySelection)
      return
    }
    await this.handleExportToRemote(repositorySelection)
  }

  public async handleExportToRemote(
    repositorySelection?: DataRepositorySelection,
  ): Promise<void> {
    if (this.appStateService.roCrateStructuralErrors.length > 0) {
      this.messageService.warn('Repair RO-Crate structural errors before exporting.')
      return
    }
    if (this.hasUnsavedRoCrateChanges()) {
      this.messageService.warn(
        nls.localize(
          'rockit/dataRepository/unsavedExportBlocked',
          'Remote export is not possible while the RO-Crate has unsaved changes. Save the RO-Crate first, then export again.',
        ),
        { timeout: 10000 },
      )
      return
    }

    if (!repositorySelection) {
      const repositories = await this.storeService.loadRepositories()
      this.repositories = repositories
      this.update()
      const exportTargetsByRepositoryId = await this.listAllExportTargets(repositories)

      const selector = new DataRepositorySelectorDialog(
        repositories,
        this.storeService,
        this.providerService,
        this.hasOpenWorkspace(),
        exportTargetsByRepositoryId,
        this.recentArpValidationError
          ? () => {
              void this.openRecentArpValidationResponse()
            }
          : undefined,
        async (repository, target, action) =>
          this.handleDeleteExportTarget(repository, target, action),
        async (_repository, target) => this.handleEditExportTarget(target),
      )
      repositorySelection = await selector.open()

      if (!repositorySelection) {
        return // User cancelled
      }
      if (repositorySelection.action === 'link') {
        await this.handleLinkLocalToRemote()
        return
      }
      if (repositorySelection.action === 'import') {
        await this.handleImportFromRemote(repositorySelection)
        return
      }
    }
    const selectedRepo = repositorySelection.repository
    const selectedExportTarget = repositorySelection.exportTarget
    if (!selectedRepo) {
      return
    }

    if (selectedRepo.providerId) {
      const operation: RepositoryOperation =
        repositorySelection.action === 'sync'
          ? 'sync'
          : selectedExportTarget
            ? 'update'
            : 'create'
      if (selectedRepo.providerId === 'arp' && operation === 'create') {
        await this.handlePluginArpCreate(selectedRepo)
        return
      }
      if (selectedRepo.providerId === 'dataverse' && operation === 'create') {
        await this.handlePluginDataverseCreate(selectedRepo)
        return
      }
      if (selectedRepo.providerId === 'arp' && operation === 'update' && selectedExportTarget) {
        await this.handlePluginArpUpdate(selectedRepo, selectedExportTarget)
        return
      }
      if (selectedRepo.providerId === 'dataverse' && operation === 'update' && selectedExportTarget) {
        await this.handlePluginDataverseUpdate(selectedRepo, selectedExportTarget)
        return
      }
      if (selectedRepo.providerId === 'arp' && operation === 'sync' && selectedExportTarget) {
        const syncOptions = repositorySelection.syncMode
          ? { metadataMode: repositorySelection.syncMode }
          : await new RepositorySyncOptionsDialog().open()
        if (!syncOptions) return
        await this.handlePluginArpSync(
          selectedRepo, selectedExportTarget, syncOptions.metadataMode)
        return
      }
      if (selectedRepo.providerId === 'dataverse' && operation === 'sync' && selectedExportTarget) {
        const syncOptions = repositorySelection.syncMode
          ? { metadataMode: repositorySelection.syncMode }
          : await new RepositorySyncOptionsDialog().open()
        if (!syncOptions) return
        await this.handlePluginDataverseSync(
          selectedRepo, selectedExportTarget, syncOptions.metadataMode)
        return
      }
      const selectCrosswalk = operation === 'create' && selectedRepo.providerId !== 'zenodo'
      const uploadOptions: {
        crosswalkId?: string | null
        providerOptions?: Record<string, string | string[]>
      } | undefined = selectCrosswalk
        ? await this.selectUploadOptionsForCreate(selectedRepo)
        : { crosswalkId: selectedExportTarget?.crosswalkFile }
      if (selectCrosswalk && !uploadOptions) return
      const crosswalkId = uploadOptions?.crosswalkId
      await this.executePluginRepositoryOperation(selectedRepo, operation, {
        repository: selectedRepo,
        exportTarget: selectedExportTarget,
        syncMode: repositorySelection.syncMode,
        ...(crosswalkId ? { crosswalkId } : {}),
        ...uploadOptions?.providerOptions,
      })
      return
    }

    this.messageService.error(
      nls.localize(
        'rockit/dataRepository/providerNotConfigured',
        "Repository '{0}' does not have a repository provider selected.",
        selectedRepo.title,
      ),
    )
  }
  protected async showArpValidationFailure(
    error: ArpRoCrateValidationError,
  ): Promise<void> {
    this.recentArpValidationError = error
    this.update()
    const issueCount = error.validationErrors.reduce(
      (count, entityError) => count + entityError.errors.length,
      0,
    )
    const action = await this.messageService.error(
      nls.localize(
        'rockit/dataRepository/serverValidationFailed',
        'Server RO-Crate validation failed. The backend rejected the upload with {0} issue(s) across {1} entity/entities.',
        issueCount,
        error.validationErrors.length,
      ),
      { timeout: 0 },
      nls.localize('rockit/dataRepository/showIssues', 'Show issues'),
    )
    if (action === nls.localize('rockit/dataRepository/showIssues', 'Show issues')) {
      await this.openArpValidationResponse(error)
    }
  }

  protected async openRecentArpValidationResponse(): Promise<void> {
    if (!this.recentArpValidationError) {
      return
    }
    await this.openArpValidationResponse(this.recentArpValidationError)
  }

  protected async openArpValidationResponse(
    error: ArpRoCrateValidationError,
  ): Promise<void> {
    const dialog = new ArpRoCrateValidationErrorsDialog(
      error.validationErrors,
      error.requestUrl,
      error.payload,
    )
    await dialog.open()
  }

  protected handleAddRepository = async () => {
    const dialog = new DataRepositoryConfigDialog(
      undefined,
      this.providerService.listProviders(),
      this.providerService,
      this.messageService,
    )
    const result = await dialog.open()
    if (result) {
      await this.storeService.saveRepository(result)
    }
  }

  protected handleEdit = async (repo: DataRepositoryConfig) => {
    const dialog = new DataRepositoryConfigDialog(
      repo,
      this.providerService.listProviders(),
      this.providerService,
      this.messageService,
    )
    const result = await dialog.open()
    if (result) {
      await this.storeService.saveRepository(result)
    }
  }

  protected hasUnsavedRoCrateChanges(): boolean {
    const crate = this.appStateService.roCrate
    return (
      this.appStateService.dirty ||
      (!!crate && this.appStateService.isRoCrateDirty(crate))
    )
  }

  protected hasOpenWorkspace(): boolean {
    return this.workspaceService.tryGetRoots().length > 0
  }

  protected async compatibleCrosswalks(
    providerId?: string,
  ): Promise<CrosswalkRegistryEntry[]> {
    const crosswalks = await this.crosswalkRegistryService.list()
    if (!providerId) return crosswalks
    const normalizedProviderId = providerId.toLocaleLowerCase()
    const compatible = crosswalks.filter((crosswalk) =>
      crosswalk.repositories?.some(
        (repository) => repository.toLocaleLowerCase() === normalizedProviderId,
      ),
    )
    return compatible.length ? compatible : crosswalks
  }

  protected async selectCrosswalkForUpload(
    repository: DataRepositoryConfig,
  ): Promise<string | null | undefined> {
    const result = await this.openUploadOptions(repository)
    return result?.crosswalkId
  }

  protected async selectCrosswalkForImport(
    repository: DataRepositoryConfig,
  ): Promise<string | null | undefined> {
    const crosswalks = await this.compatibleCrosswalks(repository.providerId)
    const noCrosswalkValue = '__rockit_no_crosswalk__'
    const result = await new RepositoryRequiredMetadataDialog({
      kind: 'form',
      title: nls.localize('rockit/dataRepository/importOptions', 'Import Options'),
      description: nls.localize('rockit/dataRepository/importCrosswalkDescription',
        'Select a metadata crosswalk to map repository metadata into the imported RO-Crate.'),
      acceptLabel: nls.localize('rockit/dataRepository/continue', 'Continue'),
      fields: [{
        id: 'crosswalkId',
        label: nls.localize('rockit/dataRepository/crosswalk', 'Metadata Crosswalk'),
        type: 'select',
        defaultValue: noCrosswalkValue,
        options: [
          { value: noCrosswalkValue,
            label: nls.localize('rockit/dataRepository/noCrosswalk', 'No crosswalk') },
          ...crosswalks.map(crosswalk => ({ value: crosswalk.id, label: crosswalk.name })),
        ],
      }],
    }).open()
    if (!result) return undefined
    return result.crosswalkId === noCrosswalkValue ? null
      : typeof result.crosswalkId === 'string' ? result.crosswalkId : null
  }

  protected async selectUploadOptionsForCreate(
    repository: DataRepositoryConfig,
  ): Promise<{
    crosswalkId: string | null
    providerOptions: Record<string, string | string[]>
  } | undefined> {
    let providerFields: RepositoryMetadataPromptField[] = []
    if (this.providerService.supports(repository, 'createOptions')) {
      const result = await this.providerService.executeForRepository<
        { repository: DataRepositoryConfig },
        { fields?: RepositoryMetadataPromptField[] }
      >(repository, 'createOptions', { repository })
      if (!result || !Array.isArray(result.fields)) {
        throw new Error('The repository provider returned invalid create options.')
      }
      providerFields = result.fields
    }
    return this.openUploadOptions(repository, providerFields)
  }

  protected async openUploadOptions(
    repository: DataRepositoryConfig,
    providerFields: RepositoryMetadataPromptField[] = [],
  ): Promise<{
    crosswalkId: string | null
    providerOptions: Record<string, string | string[]>
  } | undefined> {
    const crosswalks = await this.compatibleCrosswalks(repository.providerId)
    const noCrosswalkValue = '__rockit_no_crosswalk__'
    const fields: RepositoryMetadataPromptField[] = [{
      id: 'crosswalkId',
      label: nls.localize('rockit/dataRepository/crosswalk', 'Metadata Crosswalk'),
      type: 'select',
      defaultValue: repository.providerId === 'invenio' || crosswalks.length !== 1
        ? noCrosswalkValue : crosswalks[0].id,
      helpText: nls.localize(
        'rockit/dataRepository/crosswalkHelp',
        'A metadata crosswalk translates RO-Crate metadata into the fields expected by the repository. The selected crosswalk is saved with this export and reused for later updates and synchronization.',
      ),
      options: [
        {
          value: noCrosswalkValue,
          label: nls.localize('rockit/dataRepository/noCrosswalk', 'No crosswalk'),
        },
        ...crosswalks.map((crosswalk) => ({
          value: crosswalk.id,
          label: crosswalk.name,
        })),
      ],
    }]
    let defaultsByCrosswalk: Map<string, Record<string, string>> | undefined
    if (repository.providerId === 'invenio') {
      const crate = this.appStateService.roCrate as unknown as Record<string, unknown> | undefined
      if (!crate) throw new Error('Open an RO-Crate workspace before exporting to InvenioRDM.')
      defaultsByCrosswalk = new Map([[noCrosswalkValue, invenioExportFormDefaults(crate)]])
      for (const crosswalk of crosswalks) {
        try {
          const document = await this.crosswalkRegistryService.read(crosswalk.id)
          const mapped = buildZenodoMetadataFromCrosswalk(crate, document).metadata
          defaultsByCrosswalk.set(crosswalk.id, invenioExportFormDefaults(crate, mapped))
        } catch (error) {
          console.warn(`Could not preview InvenioRDM values from crosswalk '${crosswalk.id}'.`, error)
          defaultsByCrosswalk.set(crosswalk.id, invenioExportFormDefaults(crate))
        }
      }
      const resourceTypeField = providerFields.find(field => field.id === 'resourceTypeId')
      const availableResourceTypes = new Set(resourceTypeField?.options?.map(option => option.value) ?? [])
      for (const defaults of defaultsByCrosswalk.values()) {
        if (!availableResourceTypes.has(defaults.resourceTypeId)) defaults.resourceTypeId = ''
      }
    }
    const initialDefaults = defaultsByCrosswalk?.get(fields[0].defaultValue ?? noCrosswalkValue)
    fields.push(...providerFields.map(field => ({
      ...field,
      ...(initialDefaults && field.id in initialDefaults
        ? { defaultValue: initialDefaults[field.id] } : {}),
    })))
    const result = await new RepositoryRequiredMetadataDialog({
      kind: 'form',
      title: nls.localize('rockit/dataRepository/uploadOptions', 'Upload Options'),
      description: nls.localize(
        'rockit/dataRepository/uploadCrosswalkDescription',
        'Select the metadata crosswalk to use for this upload. The selection will be reused for later updates and synchronization.',
      ),
      acceptLabel: nls.localize('rockit/dataRepository/continue', 'Continue'),
      fields,
    }, (field, value) => field === 'crosswalkId' && typeof value === 'string'
      ? defaultsByCrosswalk?.get(value) : undefined).open()
    if (!result) return undefined
    const crosswalkId = result.crosswalkId === noCrosswalkValue ? null
      : typeof result.crosswalkId === 'string' ? result.crosswalkId : null
    const { crosswalkId: _ignored, ...providerOptions } = result
    return {
      crosswalkId,
      providerOptions,
    }
  }

  protected mergeExportTargets(
    ...targetMaps: Array<Record<string, DataRepositoryExportTarget[]>>
  ): Record<string, DataRepositoryExportTarget[]> {
    const merged: Record<string, DataRepositoryExportTarget[]> = {}
    for (const targetMap of targetMaps) {
      for (const [repositoryId, targets] of Object.entries(targetMap)) {
        const latestByMappingFile = new Map(
          (merged[repositoryId] ?? []).map((target) => [target.recordId || target.mappingFile, target]),
        )
        for (const target of targets) {
          const previous = latestByMappingFile.get(target.recordId || target.mappingFile)
          if (
            !previous ||
            (previous.lastSuccessfulActionAt ?? '').localeCompare(
              target.lastSuccessfulActionAt ?? '',
            ) < 0
          ) {
            latestByMappingFile.set(target.recordId || target.mappingFile, target)
          }
        }
        merged[repositoryId] = Array.from(latestByMappingFile.values()).sort((a, b) =>
          (b.lastSuccessfulActionAt ?? '').localeCompare(a.lastSuccessfulActionAt ?? ''),
        )
      }
    }
    return merged
  }

  protected async listAllExportTargets(
    repositories: DataRepositoryConfig[],
  ): Promise<Record<string, DataRepositoryExportTarget[]>> {
    const pluginTargets: Record<string, DataRepositoryExportTarget[]> = {}
    await Promise.all(
      repositories
        .filter(
          (repository) =>
            repository.providerId &&
            this.providerService.supports(repository, 'listTargets'),
        )
        .map(async (repository) => {
          pluginTargets[repository.id] =
            (await this.providerService.executeForRepository<
              { repository: DataRepositoryConfig },
              DataRepositoryExportTarget[]
            >(repository, 'listTargets', { repository })) ?? []
        }),
    )
    const targets = this.mergeExportTargets(
      await this.arpExportService.listExportTargets(repositories.filter(
        repository => !repository.providerId || repository.providerId === 'arp')),
      await this.nativeExportService.listExportTargets(repositories.filter(
        repository => !repository.providerId || repository.providerId === 'dataverse')),
      pluginTargets,
    )
    for (const repository of repositories) {
      targets[repository.id] = (targets[repository.id] ?? []).filter(target =>
        matchesExportRepository(target, repository))
    }
    return targets
  }

  protected findRepositoriesFromDatasetUrl(
    repositories: DataRepositoryConfig[],
    datasetUrl: string,
  ): DataRepositoryConfig[] {
    let inputHost: string | undefined
    try {
      const url = new URL(datasetUrl.trim())
      if (!['https:', 'http:'].includes(url.protocol)) return []
      inputHost = url.host.toLowerCase()
    } catch {
      return []
    }
    return repositories.filter((repository) => {
      try {
        const url = new URL(repository.baseUrl.trim())
        return ['https:', 'http:'].includes(url.protocol) && url.host.toLowerCase() === inputHost
      } catch {
        return false
      }
    })
  }

  protected async handleEditExportTarget(target: DataRepositoryExportTarget): Promise<boolean> {
    try {
      const entry = await this.exportRecordService.readExport(target)
      const crosswalks = await this.crosswalkRegistryService.list()
      const result = await new DataRepositoryExportRecordDialog(entry, crosswalks).open()
      if (!result || result.crosswalkId === entry.crosswalkFile) return false
      if (result.crosswalkId && !(await this.crosswalkRegistryService.read(result.crosswalkId))) {
        throw new Error(nls.localize(
          'rockit/dataRepository/selectedCrosswalkMissing',
          "The selected crosswalk '{0}' is no longer registered.",
          result.crosswalkId,
        ))
      }
      await this.exportRecordService.changeCrosswalk(target, result.crosswalkId)
      target.crosswalkFile = result.crosswalkId
      return true
    } catch (error) {
      this.messageService.error(nls.localize(
        'rockit/dataRepository/editExportFailed',
        'Could not edit the export record: {0}',
        error instanceof Error ? error.message : String(error),
      ))
      return false
    }
  }

  protected async handleDeleteExportTarget(
    repository: DataRepositoryConfig,
    target: DataRepositoryExportTarget,
    action: ExportDeleteAction,
  ): Promise<boolean> {
    const repositoryKind =
      repository.providerId === 'dataverse'
        ? ('dataverse' as const)
        : repository.providerId === 'arp'
          ? ('arp-dataverse' as const)
          : ('unknown' as const)
    const dialog = new DataRepositoryExportDeleteDialog(target, action, repositoryKind)
    if (!(await dialog.open())) {
      return false
    }

    const deleteRemote = action === 'delete'
    const loadMask = this.providerService.beginOperationProgress(
      repository,
      'delete',
      deleteRemote
        ? nls.localize(
            'rockit/dataRepository/deletingRemoteDatasetFrom',
            'Deleting the remote dataset from {0}...',
            repository.title,
          )
        : nls.localize(
            'rockit/dataRepository/removingLocalExportLink',
            'Removing the local export link...',
          ),
    )
    try {
      await this.waitForLoadMaskPaint()
      if (deleteRemote) {
        await this.providerService.executeForRepository(repository, 'delete', {
          repository,
          exportTarget: target,
        })
      }
      await this.exportDeleteService.unlinkExport(target)
      return true
    } catch (error) {
      console.error('Export deletion failed:', error)
      loadMask.dispose()
      const errorDialog = new DataRepositoryExportDeleteErrorDialog(
        error instanceof Error ? error.message : String(error),
      )
      await errorDialog.open()
      return false
    } finally {
      loadMask.dispose()
    }
  }

  protected async waitForLoadMaskPaint(): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }
      setTimeout(finish, 50)
      requestAnimationFrame(() => requestAnimationFrame(finish))
    })
  }

  protected async runRepositoryOperation<T>(
    repository: DataRepositoryConfig,
    operation: RepositoryOperation,
    task: () => Promise<T>,
  ): Promise<T> {
    return this.providerService.withOperationProgress(repository, operation, async () => {
      await this.waitForLoadMaskPaint()
      const result = await task()
      if (
        operation === 'sync' &&
        result &&
        !(result as { cancelled?: boolean }).cancelled
      ) {
        this.providerService.updateOperationProgress(
          repository,
          operation,
          nls.localize(
            'rockit/dataRepository/progress/refreshing',
            'Refreshing local RO-Crate...',
          ),
        )
        await this.providerService.withUserInput(() => this.roCrateLoader.refresh())
        await this.loadData()
      }
      return result
    })
  }

  protected async executePluginRepositoryOperation(
    repository: DataRepositoryConfig,
    operation: RepositoryOperation,
    input: unknown,
  ): Promise<void> {
    const provider = this.providerService.getProviderForRepository(repository)
    try {
      const result = await this.runRepositoryOperation(repository, operation, () =>
        this.providerService.executeForRepository(repository, operation, input),
      )
      const operationResult =
        result && typeof result === 'object'
          ? (result as {
              cancelled?: boolean
              openedWorkspace?: boolean
              landingPage?: string
            })
          : undefined
      if (operationResult?.cancelled) {
        return
      }
      if (operation === 'import' && !operationResult?.openedWorkspace) {
        await this.roCrateLoader.refresh()
        await this.loadData()
      }
      const message = nls.localize(
        'rockit/dataRepository/pluginOperationCompleted',
        '{0} completed the {1} operation.',
        provider?.displayName ?? repository.providerId ?? repository.title,
        operation,
      )
      if (
        (repository.providerId === 'zenodo' || repository.providerId === 'invenio') &&
        (operation === 'create' || operation === 'update') &&
        typeof operationResult?.landingPage === 'string'
      ) {
        this.showTargetNotification(message, operationResult.landingPage, 10000)
      } else {
        void this.messageService.info(message)
      }
    } catch (error) {
      console.error(`Repository plugin '${operation}' operation failed:`, error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/pluginOperationFailed',
          '{0} failed: {1}',
          provider?.displayName ?? repository.providerId ?? repository.title,
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async handlePluginArpImport(
    repository: DataRepositoryConfig,
    recordUrl: string,
  ): Promise<void> {
    try {
      const result = await this.runRepositoryOperation(repository, 'import', async () => {
        const download = await this.providerService.executeForRepository<
          { repository: DataRepositoryConfig; recordUrl: string },
          ArpProviderImportDownload
        >(repository, 'import', { repository, recordUrl })
        if (!download) {
          throw new Error('The ARP provider returned no import result.')
        }
        this.providerService.updateOperationProgress(
          repository,
          'import',
          nls.localize(
            'rockit/dataRepository/progress/extracting',
            'Extracting downloaded dataset...',
          ),
        )
        return this.arpImportService.completeProviderImport(repository, download)
      })
      if ('cancelled' in result) return
      this.messageService.info(
        nls.localize(
          'rockit/dataRepository/importedDataset',
          'Dataset imported to {0}. Extracted {1} file(s).',
          result.targetDirectory.path.fsPath(),
          result.extractedFileCount,
        ),
        { timeout: 10000 },
      )
    } catch (error) {
      console.error('ARP plugin import failed:', error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/importFailed',
          'Dataset import failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async handlePluginDataverseImport(
    repository: DataRepositoryConfig,
    recordUrl: string,
  ): Promise<void> {
    try {
      const result = await this.runRepositoryOperation(repository, 'import', async () => {
        const download = await this.providerService.executeForRepository<
          { repository: DataRepositoryConfig; recordUrl: string },
          DataverseProviderImportDownload
        >(repository, 'import', { repository, recordUrl })
        if (!download) {
          throw new Error('The Dataverse provider returned no import result.')
        }
        this.providerService.updateOperationProgress(
          repository,
          'import',
          nls.localize(
            'rockit/dataRepository/progress/extracting',
            'Extracting downloaded dataset...',
          ),
        )
        return this.nativeImportService.completeProviderImport(repository, download)
      })
      if ('cancelled' in result) return
      const message = result.hasRoCrateMetadata
        ? nls.localize(
            'rockit/dataRepository/importedDataset',
            'Dataset imported to {0}. Extracted {1} file(s).',
            result.targetDirectory.path.fsPath(),
            result.extractedFileCount,
          )
        : nls.localize(
            'rockit/dataRepository/importedWithoutMetadata',
            'Dataverse dataset imported to {0}. Extracted {1} file(s). No ro-crate-metadata.json was included, so the workspace can create one after opening.',
            result.targetDirectory.path.fsPath(),
            result.extractedFileCount,
          )
      this.messageService.info(message, { timeout: 10000 })
    } catch (error) {
      console.error('Dataverse plugin import failed:', error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/importFailed',
          'Dataset import failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async handlePluginArpCreate(repository: DataRepositoryConfig): Promise<void> {
    try {
      const crosswalks = await this.crosswalkRegistryService.list()
      const missingMetadata = await this.getMissingArpDatasetCreationMetadata()
      if (missingMetadata.length) {
        this.messageService.error(
          nls.localize(
            'rockit/dataRepository/missingCitationMetadata',
            'ARP export requires citation metadata before creating a Dataverse dataset: {0}. Fill these fields in the root Dataset citation metadata, then export again.',
            missingMetadata.join(', '),
          ),
          { timeout: 15000 },
        )
        return
      }
      const selection = await new DataverseCollectionBrowserDialog(
        repository,
        this.providerService,
      ).open()
      if (!selection) return
      const defaults = await this.nativeExportService.getDatasetCreationMetadataDefaults()
      let languages: Array<{ value: string; label: string }>
      try {
        const payload = await this.providerService.executeForRepository(
          repository,
          'metadataLanguages',
          {
            repository,
            collectionId: selection.collection.alias || selection.collection.id,
          },
        )
        languages = this.arpExportService.metadataLanguageOptionsFromPayload(payload)
      } catch (error) {
        console.warn('Could not load ARP metadata languages; using defaults.', error)
        languages = this.arpExportService.metadataLanguageOptionsFromPayload(undefined)
      }
      const uploadOptions = await new NativeDataverseDatasetMetadataDialog(defaults, {
        title: nls.localize(
          'rockit/dataRepository/requiredArpMetadata',
          'Required ARP Dataset Metadata',
        ),
        metadataLanguageOptions: languages,
        defaultMetadataLanguage:
          defaults.metadataLanguage ??
          languages.find((option) => option.value === 'en')?.value ??
          languages[0]?.value,
        requiredCitationFields: this.nativeExportService.requiredDatasetCreationFields(),
        subjectOptions: this.nativeExportService.datasetCreationSubjectOptions(),
        crosswalks,
        defaultCrosswalkId: '',
      }).open()
      if (!uploadOptions) return
      const result = await this.runRepositoryOperation(repository, 'create', () =>
        this.arpExportService.exportToArpWithProvider(
          repository,
          selection.collection,
          uploadOptions.metadata,
          async (input) => {
            const response = await this.providerService.executeForRepository<
              typeof input,
              ArpProviderCreateResult | ArpProviderCreateValidationResult
            >(repository, 'create', input)
            if (!response)
              throw new Error('The ARP provider returned no creation result.')
            return response
          },
          uploadOptions.crosswalkId,
        ),
      )
      const target =
        result.target || result.dataverseUrl || result.pid || result.requestUrl
      this.showTargetNotification(
        nls.localize(
          'rockit/dataRepository/zipExportCompleted',
          'RO-Crate ZIP export completed: {0}',
          target,
        ),
        target,
        8000,
      )
      if (result.unmappedEntityIds.length) {
        this.messageService.warn(
          nls.localize(
            'rockit/dataRepository/exportUnmappedIds',
            'RO-Crate export completed, but {0} entity ID mapping(s) could not be inferred. Empty values were written to .rockit/{1}.',
            result.unmappedEntityIds.length,
            result.mappingFileName,
          ),
          { timeout: 10000 },
        )
      }
    } catch (error) {
      await this.arpExportService.markActiveExportFailed(error)
      console.error('ARP provider export failed:', error)
      if (error instanceof ArpRoCrateValidationError) {
        await this.showArpValidationFailure(error)
        return
      }
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/zipExportFailed',
          'RO-Crate ZIP export failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async handlePluginDataverseCreate(
    repository: DataRepositoryConfig,
  ): Promise<void> {
    try {
      const crosswalks = await this.compatibleCrosswalks(repository.providerId)
      const selection = await new DataverseCollectionBrowserDialog(
        repository,
        this.providerService,
      ).open()
      if (!selection) return
      const fallbackCrosswalkIds = crosswalks
        .filter((crosswalk) => crosswalk.builtIn && crosswalk.repositories?.includes('dataverse'))
        .map((crosswalk) => crosswalk.id)
      const loadDefaults = (crosswalkId: string | null) =>
        this.nativeExportService.getDatasetCreationMetadataDefaults(crosswalkId, fallbackCrosswalkIds)
      const defaultCrosswalkId = crosswalks.length === 1 ? crosswalks[0].id : undefined
      const defaults = await loadDefaults(defaultCrosswalkId ?? null)
      const uploadOptions = await new NativeDataverseDatasetMetadataDialog(defaults, {
        requiredCitationFields: this.nativeExportService.requiredDatasetCreationFields(),
        subjectOptions: this.nativeExportService.datasetCreationSubjectOptions(),
        crosswalks,
        defaultCrosswalkId,
        loadDefaults,
      }).open()
      if (!uploadOptions) return
      const metadataBlockResult = await this.providerService.executeForRepository<
        { repository: DataRepositoryConfig; collectionId: string },
        { aliases?: string[] }
      >(repository, 'metadataBlocks', {
        repository,
        collectionId: selection.collection.alias || selection.collection.id,
      })
      const enabledMetadataBlocks = Array.isArray(metadataBlockResult?.aliases)
        ? new Set(metadataBlockResult.aliases)
        : undefined
      const result = await this.runRepositoryOperation(repository, 'create', () =>
        this.nativeExportService.exportToDataverseWithProvider(
          repository,
          selection.collection,
          uploadOptions.metadata,
          enabledMetadataBlocks,
          async (input) => {
            const response = await this.providerService.executeForRepository<
              typeof input,
              DataverseProviderCreateResult
            >(repository, 'create', input)
            if (!response) {
              throw new Error('The Dataverse provider returned no creation result.')
            }
            return response
          },
          uploadOptions.crosswalkId,
        ),
      )
      const createdDataset = result.persistentId || result.datasetId || result.requestUrl
      this.showTargetNotification(
        nls.localize(
          'rockit/dataRepository/datasetCreated',
          'Dataverse dataset created: {0}. Uploaded {1} files.',
          result.target || createdDataset,
          result.uploadedFiles.length,
        ),
        String(result.target || createdDataset),
        8000,
      )
      if (result.unmappedEntityIds.length) {
        this.messageService.warn(
          nls.localize(
            'rockit/dataRepository/creationUnmappedIds',
            'Dataverse dataset created, but {0} entity ID mapping(s) could not be inferred. Empty values were written to .rockit/{1}.',
            result.unmappedEntityIds.length,
            result.mappingFileName,
          ),
          { timeout: 10000 },
        )
      }
    } catch (error) {
      console.error('Dataverse provider export failed:', error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/dataverseCreationFailed',
          'Dataverse dataset creation failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async handlePluginArpUpdate(
    repository: DataRepositoryConfig,
    exportTarget: DataRepositoryExportTarget,
  ): Promise<void> {
    try {
      const result = await this.runRepositoryOperation(repository, 'update', () =>
        this.arpExportService.updateArpWithProvider(
          repository,
          exportTarget,
          async (input) => {
            const response = await this.providerService.executeForRepository<
              typeof input,
              unknown
            >(repository, 'update', input)
            if (!response) throw new Error('The ARP provider returned no update result.')
            return response
          },
        ),
      )
      if (!result) return
      this.showTargetNotification(
        nls.localize(
          'rockit/dataRepository/arpUpdateCompleted',
          'ARP update completed for {0}. Uploaded {1} new file(s), replaced {2} changed file(s), and removed {3} file(s).',
          result.target,
          result.addedFileCount,
          result.changedFileCount,
          result.removedFileCount,
        ),
        result.target,
        10000,
      )
      if (result.unmappedEntityIds.length && result.mappingFileName) {
        const previewLimit = 15
        const idPreview = result.unmappedEntityIds
          .slice(0, previewLimit)
          .map((id) => `- ${id.length > 80 ? `${id.slice(0, 77)}...` : id}`)
          .join('\n')
        const remainingCount = result.unmappedEntityIds.length - previewLimit
        this.messageService.warn(
          `${nls.localize(
            'rockit/dataRepository/updateUnmappedIds',
            'ARP update completed, but {0} entity ID mapping(s) could not be inferred. Empty values were written to .rockit/{1}.',
            result.unmappedEntityIds.length,
            result.mappingFileName,
          )}\n${idPreview}${remainingCount > 0 ? `\n- ${nls.localize('rockit/dataRepository/andMore', '...and {0} more', remainingCount)}` : ''}`,
          { timeout: 10000 },
        )
      }
    } catch (error) {
      await this.arpExportService.markActiveExportFailed(error)
      console.error('ARP provider update failed:', error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/arpUpdateFailed',
          'ARP file update failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async handlePluginDataverseUpdate(
    repository: DataRepositoryConfig,
    exportTarget: DataRepositoryExportTarget,
  ): Promise<void> {
    try {
      const result = await this.runRepositoryOperation(repository, 'update', () =>
        this.nativeExportService.updateDataverseWithProvider(
          repository,
          exportTarget,
          async (input) => {
            const response = await this.providerService.executeForRepository<
              typeof input,
              unknown
            >(repository, 'update', input)
            if (!response)
              throw new Error('The Dataverse provider returned no update result.')
            return response
          },
        ),
      )
      if (!result) return
      this.showTargetNotification(
        nls.localize(
          'rockit/dataRepository/dataverseUpdateCompleted',
          'Dataverse update completed for {0}. Uploaded {1} new file(s), replaced {2} changed file(s), and removed {3} file(s).',
          result.target,
          result.addedFileCount,
          result.replacedFileCount,
          result.removedFileCount,
        ),
        result.target,
        10000,
      )
    } catch (error) {
      console.error('Dataverse provider update failed:', error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/dataverseUpdateFailed',
          'Dataverse update failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async handlePluginDataverseSync(
    repository: DataRepositoryConfig,
    exportTarget: DataRepositoryExportTarget,
    metadataMode: RepositorySyncMode,
  ): Promise<void> {
    try {
      const result = await this.runRepositoryOperation(repository, 'sync', () =>
        this.nativeExportService.syncDataverseWithProvider(
          repository,
          exportTarget,
          { metadataMode },
          async (input) => {
            const response = await this.providerService.executeForRepository<
              typeof input,
              unknown
            >(repository, 'sync', input)
            if (!response)
              throw new Error('The Dataverse provider returned no sync result.')
            return response
          },
        ),
      )
      if (!result) return
      void this.messageService.info(
        nls.localize(
          'rockit/dataRepository/dataverseSyncCompleted',
          'Dataverse sync completed for {0}. Downloaded {1} new file(s), replaced {2} changed file(s), and kept {3} unchanged file(s).',
          result.target,
          result.downloadedFileCount,
          result.replacedFileCount,
          result.keptLocalFileCount,
        ),
        { timeout: 12000 },
      )
    } catch (error) {
      console.error('Dataverse provider sync failed:', error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/dataverseSyncFailed',
          'Dataverse sync failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async handlePluginArpSync(
    repository: DataRepositoryConfig,
    exportTarget: DataRepositoryExportTarget,
    metadataMode: RepositorySyncMode,
  ): Promise<void> {
    try {
      const result = await this.runRepositoryOperation(repository, 'sync', () =>
        this.arpExportService.syncArpWithProvider(
          repository,
          exportTarget,
          metadataMode,
          async (input) => {
            const response = await this.providerService.executeForRepository<
              typeof input,
              unknown
            >(repository, 'sync', input)
            if (!response) throw new Error('The ARP provider returned no sync result.')
            return response
          },
        ),
      )
      void this.messageService.info(
        nls.localize(
          'rockit/dataRepository/arpSyncCompleted',
          'ARP sync completed for {0}. Downloaded {1} new file(s), replaced {2} changed file(s), and kept {3} local-only file(s).',
          result.target,
          result.downloadedFileCount,
          result.replacedFileCount,
          result.removedRemoteFileCount,
        ),
        { timeout: 10000 },
      )
      if (result.unmappedEntityIds.length && result.mappingFileName) {
        const previewLimit = 15
        const idPreview = result.unmappedEntityIds
          .slice(0, previewLimit)
          .map((id) => `- ${id.length > 80 ? `${id.slice(0, 77)}...` : id}`)
          .join('\n')
        const remainingCount = result.unmappedEntityIds.length - previewLimit
        this.messageService.warn(
          `${nls.localize(
            'rockit/dataRepository/syncUnmappedIds',
            'ARP sync completed, but {0} entity ID mapping(s) could not be inferred. Empty values remain in .rockit/{1}.',
            result.unmappedEntityIds.length,
            result.mappingFileName,
          )}\n${idPreview}${remainingCount > 0 ? `\n- ${nls.localize('rockit/dataRepository/andMore', '...and {0} more', remainingCount)}` : ''}`,
          { timeout: 10000 },
        )
      }
    } catch (error) {
      await this.arpExportService.markActiveExportFailed(error)
      console.error('ARP provider sync failed:', error)
      this.messageService.error(
        nls.localize(
          'rockit/dataRepository/arpSyncFailed',
          'ARP sync failed: {0}',
          error instanceof Error ? error.message : String(error),
        ),
        { timeout: 10000 },
      )
    }
  }

  protected async getMissingArpDatasetCreationMetadata(): Promise<string[]> {
    const metadata = await this.nativeExportService.getDatasetCreationMetadataDefaults()
    const requiredCitationFields =
      this.nativeExportService.requiredDatasetCreationFields()
    const missing: string[] = []
    if (requiredCitationFields.has('title') && !metadata.title.trim()) {
      missing.push(this.nativeExportService.datasetCreationFieldLabel('title'))
    }
    if (requiredCitationFields.has('author') && !metadata.authorNames.length) {
      missing.push(this.nativeExportService.datasetCreationFieldLabel('author'))
    }
    if (requiredCitationFields.has('datasetContact') && !metadata.contactEmails.length) {
      missing.push(this.nativeExportService.datasetCreationFieldLabel('datasetContact'))
    }
    if (requiredCitationFields.has('dsDescription') && !metadata.descriptions.length) {
      missing.push(this.nativeExportService.datasetCreationFieldLabel('dsDescription'))
    }
    if (requiredCitationFields.has('subject') && !metadata.subjects.length) {
      missing.push(this.nativeExportService.datasetCreationFieldLabel('subject'))
    }
    return missing
  }

  protected async getRepositoryExportDocumentationUrl(): Promise<string> {
    try {
      const appInfo = await this.applicationServer.getApplicationInfo()
      return buildDocumentationUrl(
        appInfo?.version ?? 'latest',
        ROCKIT_DOCUMENTATION_PAGES.REPOSITORY_EXPORT_IMPORT,
      )
    } catch (error) {
      console.warn('Failed to resolve the application version for documentation:', error)
      return buildDocumentationUrl(
        'latest',
        ROCKIT_DOCUMENTATION_PAGES.REPOSITORY_EXPORT_IMPORT,
      )
    }
  }

  // Handles single item deletion from the Action column
  protected handleDelete = async (repo: DataRepositoryConfig) => {
    const dialog = new DataRepositoryDeleteDialog(repo.title)
    const confirmed = await dialog.open()
    if (confirmed) {
      await this.storeService.deleteRepositories([repo.id])
    }
  }

  // Handles bulk deletion from the Toolbar
  protected handleDeleteSelected = async () => {
    const count = this.selectedKeys.length
    if (count === 0) return

    const dialog = new DataRepositoryDeleteDialog(count)
    const confirmed = await dialog.open()
    if (confirmed) {
      await this.storeService.deleteRepositories(
        this.selectedKeys.map((k) => k.toString()),
      )
      this.selectedKeys = []
    }
  }

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg)
    this.node.innerHTML = ''
    this.render()
    this.loadData()
  }

  protected onUpdateRequest(msg: Message): void {
    super.onUpdateRequest(msg)
    this.render()
  }

  protected render(): void {
    if (!this.isAttached) return

    this.node.classList.add('data-repository-manager-widget')

    if (!this.reactRoot) {
      this.reactRoot = createRoot(this.node)
    }

    this.reactRoot.render(
      <div className="data-repo-layout-container">
        <DataRepositoryToolbar
          onImport={this.handleImport}
          onExport={this.handleExport}
          onConfigure={this.handleAddRepository}
          selectedCount={this.selectedKeys.length} // NEW
          onDeleteSelected={this.handleDeleteSelected} // NEW
        />
        <DataRepositoryTable
          providerService={this.providerService}
          repositories={this.repositories}
          isLoading={this.isLoading}
          onDelete={this.handleDelete}
          onEdit={this.handleEdit}
          selectedKeys={this.selectedKeys} // NEW
          onSelectionChange={this.handleSelectionChange} // NEW
        />
      </div>,
    )
  }

  protected onBeforeDetach(msg: Message): void {
    this.disposables.dispose()
    if (this.reactRoot) {
      this.reactRoot.unmount()
      this.reactRoot = undefined
    }
    super.onBeforeDetach(msg)
  }

  storeState(): object {
    return {}
  }
  restoreState(): void {}
}

// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { inject, injectable } from 'inversify'
import { nls } from '@theia/core/lib/common/nls'
import { CrosswalkRegistry } from 'crosswalk-manager/lib/browser/crosswalk-registry'
import {
  applyZenodoMetadataToRoCrate,
  buildZenodoMetadataFromCrosswalk,
  missingRequiredZenodoMetadataFields,
  zenodoMetadataOptions,
} from 'crosswalk-manager/lib/browser/zenodo-crosswalk-engine'

import { RepositoryRequiredMetadataDialog } from '../components/repository-required-metadata-dialog'
import { RepositoryOperationProgressService } from '../repository-operation-progress'

type JsonObject = Record<string, unknown>

export interface PrepareRepositoryMetadataInput {
  repositoryType: string
  crosswalkId: string
  crate: JsonObject
  existingMetadata?: JsonObject
  forUpdate?: boolean
  repositoryOptions?: Record<string, Array<{ value: string; label: string }>>
  crosswalkOptions?: Array<{ value: string; label: string }>
}

export interface PreparedRepositoryMetadata {
  metadata: JsonObject
  crosswalkId?: string
}

const NO_CROSSWALK_VALUE = '__rockit_no_crosswalk__'

export interface ApplyRepositoryMetadataInput {
  repositoryType: string
  crosswalkId: string
  crate: JsonObject
  metadata: JsonObject
}

const PRESERVED_ZENODO_ACCESS_FIELDS = [
  'access_right',
  'license',
  'embargo_date',
  'access_conditions',
]

/**
 * Application-owned crosswalk boundary around repository operations.
 *
 * RocKIT maps metadata before invoking a provider and maps its response after
 * it returns. Providers never receive crosswalk documents or call this service.
 */
@injectable()
export class RepositoryCrosswalkService {
  @inject(RepositoryOperationProgressService)
  protected readonly operationProgressService: RepositoryOperationProgressService
  constructor(
    @inject(CrosswalkRegistry)
    protected readonly registry: CrosswalkRegistry,
  ) {}

  async prepareRepositoryMetadata(
    input: PrepareRepositoryMetadataInput,
  ): Promise<PreparedRepositoryMetadata> {
    this.requireRepositoryType(input?.repositoryType, 'zenodo')
    let crosswalkId = input?.crosswalkId
    let crosswalk = await this.readCrosswalk(crosswalkId)
    let { metadata, diagnostics } = buildZenodoMetadataFromCrosswalk(input.crate, crosswalk)

    if (input.forUpdate) {
      const missing = missingRequiredZenodoMetadataFields(metadata, crosswalk)
        .filter(field => !PRESERVED_ZENODO_ACCESS_FIELDS.includes(field))
      if (missing.length) {
        throw new Error(`The RO-Crate cannot update Zenodo because these required metadata fields are missing: ${missing.join(', ')}.`)
      }
      return { metadata, crosswalkId }
    }

    if (input.existingMetadata) {
      for (const field of PRESERVED_ZENODO_ACCESS_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(input.existingMetadata, field)) {
          metadata[field] = input.existingMetadata[field]
        } else {
          delete metadata[field]
        }
      }
      this.requireCompleteMetadata(metadata, crosswalk, 'update Zenodo')
      return { metadata, crosswalkId }
    }

    let missing = missingRequiredZenodoMetadataFields(metadata, crosswalk)
    const fallbackAccessRight = diagnostics.some(
      diagnostic => diagnostic.targetField === 'access_right' && diagnostic.outcome === 'defaulted',
    )
    const needsAccessPolicy = missing.some(field =>
      PRESERVED_ZENODO_ACCESS_FIELDS.includes(field),
    )

    if (input.crosswalkOptions?.length || fallbackAccessRight || needsAccessPolicy) {
      const prompt = () => this.promptForZenodoAccessPolicy(
        metadata,
        crosswalk,
        input.repositoryOptions?.license ?? [],
        input.crosswalkOptions ?? [],
        crosswalkId,
      )
      const supplied = this.operationProgressService
        ? await this.operationProgressService.withUserInput(prompt)
        : await prompt()
      const selectedCrosswalkId = this.text(supplied.crosswalkId) ?? crosswalkId
      delete supplied.crosswalkId
      if (selectedCrosswalkId === NO_CROSSWALK_VALUE) {
        metadata = this.unmappedRootMetadata(input.crate)
        Object.assign(metadata, supplied)
        return { metadata, crosswalkId: undefined }
      }
      if (selectedCrosswalkId !== crosswalkId) {
        crosswalkId = selectedCrosswalkId
        crosswalk = await this.readCrosswalk(crosswalkId)
        metadata = buildZenodoMetadataFromCrosswalk(input.crate, crosswalk).metadata
      }
      Object.assign(metadata, supplied)
      for (const field of ['license', 'embargo_date', 'access_conditions']) {
        if (!Object.prototype.hasOwnProperty.call(supplied, field)) {
          delete metadata[field]
        }
      }
      missing = missingRequiredZenodoMetadataFields(metadata, crosswalk)
    }

    if (missing.length) {
      throw new Error(
        `The RO-Crate cannot be exported to Zenodo because these required metadata fields are missing: ${missing.join(', ')}.`,
      )
    }
    return { metadata, crosswalkId }
  }

  async applyRepositoryMetadata(input: ApplyRepositoryMetadataInput) {
    this.requireRepositoryType(input?.repositoryType, 'zenodo')
    const crosswalk = await this.readCrosswalk(input?.crosswalkId)
    return applyZenodoMetadataToRoCrate(input.crate, input.metadata, crosswalk)
  }

  protected async readCrosswalk(id: string): Promise<JsonObject> {
    if (!id?.trim()) {
      throw new Error('Select a metadata crosswalk for this repository.')
    }
    const document = await this.registry.read(id)
    if (!document) {
      throw new Error(`The selected crosswalk '${id}' is no longer registered.`)
    }
    return document as JsonObject
  }

  protected requireRepositoryType(actual: string, expected: string): void {
    if (actual !== expected) {
      throw new Error(`The application crosswalk engine does not support '${String(actual)}'.`)
    }
  }

  protected requireCompleteMetadata(metadata: JsonObject, crosswalk: JsonObject, action: string): void {
    const missing = missingRequiredZenodoMetadataFields(metadata, crosswalk)
    if (missing.length) {
      throw new Error(
        `The RO-Crate cannot ${action} because these required metadata fields are missing: ${missing.join(', ')}.`,
      )
    }
  }

  protected async promptForZenodoAccessPolicy(
    metadata: JsonObject,
    crosswalk: JsonObject,
    repositoryLicenses: Array<{ value: string; label: string }>,
    crosswalkOptions: Array<{ value: string; label: string }>,
    crosswalkId: string,
  ): Promise<JsonObject> {
    const defaultLicense =
      this.text(metadata.license) || (metadata.upload_type === 'dataset' ? 'cc-zero' : 'cc-by')
    const licenses = this.withDefaultLicenses(
      repositoryLicenses.length
        ? repositoryLicenses
        : zenodoMetadataOptions('license', crosswalk),
    )
    if (!licenses.some(option => option.value === defaultLicense)) {
      licenses.unshift({
        value: defaultLicense,
        label: nls.localize(
          'rockit/dataRepository/currentValue',
          '{0} (current value)',
          defaultLicense,
        ),
      })
    }

    const supplied = await new RepositoryRequiredMetadataDialog({
      kind: 'form',
      title: nls.localize('rockit/dataRepository/requiredZenodoMetadata', 'Required Zenodo Metadata'),
      description: nls.localize(
        'rockit/dataRepository/requiredZenodoMetadataDescription',
        'Complete the repository-required values that could not be mapped from the RO-Crate.',
      ),
      acceptLabel: nls.localize('rockit/dataRepository/export', 'Export'),
      fields: [
        ...(crosswalkOptions.length ? [{
          id: 'crosswalkId',
          label: nls.localize('rockit/dataRepository/crosswalk', 'Metadata Crosswalk'),
          type: 'select' as const,
          defaultValue: crosswalkId,
          options: [{
            value: NO_CROSSWALK_VALUE,
            label: nls.localize('rockit/dataRepository/noCrosswalk', 'No crosswalk'),
          }, ...crosswalkOptions],
          helpText: nls.localize(
            'rockit/dataRepository/crosswalkHelp',
            'A metadata crosswalk translates RO-Crate metadata into the fields expected by the repository. The selected crosswalk is saved with this export and reused for later updates and synchronization.',
          ),
        }] : []),
        {
          id: 'access_right',
          label: nls.localize('rockit/dataRepository/accessRight', 'Access right'),
          type: 'select',
          required: true,
          defaultValue: this.text(metadata.access_right) || 'open',
          options: zenodoMetadataOptions('access_right', crosswalk),
        },
        {
          id: 'license',
          label: nls.localize('rockit/dataRepository/license', 'License'),
          type: 'select',
          required: true,
          searchable: true,
          defaultValue: defaultLicense,
          options: licenses,
          visibleWhen: { field: 'access_right', values: ['open', 'embargoed'] },
          description: nls.localize(
            'rockit/dataRepository/zenodoLicenseDescription',
            'The selected license applies to all files in this deposition. Zenodo licenses the metadata separately under Creative Commons Zero.',
          ),
        },
        {
          id: 'embargo_date',
          label: nls.localize('rockit/dataRepository/embargoEndDate', 'Embargo end date'),
          type: 'date',
          required: true,
          defaultValue: this.text(metadata.embargo_date) || '',
          visibleWhen: { field: 'access_right', values: ['embargoed'] },
        },
        {
          id: 'access_conditions',
          label: nls.localize('rockit/dataRepository/accessConditions', 'Access conditions'),
          type: 'textarea',
          required: true,
          defaultValue: this.text(metadata.access_conditions) || '',
          visibleWhen: { field: 'access_right', values: ['restricted'] },
        },
      ],
    }).open()
    if (!supplied) {
      throw new Error(nls.localize(
        'rockit/dataRepository/zenodoMetadataCancelled',
        'Zenodo export was cancelled while completing required metadata.',
      ))
    }
    return supplied
  }

  protected withDefaultLicenses(options: Array<{ value: string; label: string }>) {
    const byValue = new Map(options.map(option => [option.value, option]))
    for (const value of ['cc-zero', 'cc-by']) {
      if (!byValue.has(value)) {
        byValue.set(value, { value, label: value })
      }
    }
    return Array.from(byValue.values())
  }

  protected unmappedRootMetadata(crate: JsonObject): JsonObject {
    const graph = crate['@graph']
    if (!Array.isArray(graph)) {
      throw new Error('The RO-Crate does not contain an @graph array.')
    }
    const root = graph.find(entity =>
      entity && typeof entity === 'object' && !Array.isArray(entity) && entity['@id'] === './',
    )
    if (!root) {
      throw new Error('The RO-Crate does not contain a root dataset entity.')
    }
    return Object.fromEntries(
      Object.entries(root).filter(([field]) => !field.startsWith('@')),
    )
  }

  protected text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }
}

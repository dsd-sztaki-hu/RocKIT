// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

jest.mock('rockit-common/lib/browser', () => ({
  MetadataProfileManager: Symbol('MetadataProfileManager'),
  SchemaValidatorManager: Symbol('SchemaValidatorManager'),
}))
jest.mock('@theia/filesystem/lib/browser/file-service', () => ({ FileService: class FileService {} }))
jest.mock('@theia/workspace/lib/browser', () => ({ WorkspaceService: class WorkspaceService {} }))
jest.mock('@theia/core/lib/common/file-uri', () => ({
  FileUri: { create: (value: string) => ({ toString: () => `file:///${value.replace(/\\/g, '/')}` }) },
}))

const { SchemaValidatorService } = require('../src/browser/schema-validator-service')

describe('SchemaValidatorService', () => {
  const profile = {
    classes: {
      Dataset: {
        inputs: [
          {
            name: 'name',
            label: 'Title',
            type: ['Text'],
            required: true,
            multiple: false,
          },
          {
            name: 'datasetContact',
            label: 'Point of Contact',
            type: ['datasetContact'],
            required: false,
            multiple: true,
          },
        ],
      },
      datasetContact: {
        inputs: [
          {
            name: 'datasetContactEmail',
            label: 'E-mail',
            type: ['Text'],
            required: true,
            multiple: false,
          },
        ],
      },
    },
  }

  function createService(): any {
    const service = new SchemaValidatorService()
    ;(service as any).schemaManagerService = {
      getMergedProfile: jest.fn(),
    }
    ;(service as any).appStateService = {
      profileList: [],
    }
    const root = {
      resolve: jest.fn((id: string) => ({ id, normalizePath() { return this } })),
      isEqualOrParent: jest.fn(() => true),
    }
    ;(service as any).workspaceService = {
      tryGetRoots: jest.fn(() => [{ resource: root }]),
    }
    ;(service as any).fileService = {
      exists: jest.fn(async () => true),
    }
    return service
  }

  const baseProfileWithoutContactRules = {
    classes: {
      Dataset: {
        inputs: [
          {
            name: 'name',
            label: 'Title',
            type: ['Text'],
            required: true,
            multiple: false,
          },
        ],
      },
    },
  }

  it('keeps non-root required-field errors when a linked entity is added incrementally', async () => {
    const service = createService()
    const initialCrate = {
      '@graph': [
        {
          '@id': './',
          '@type': 'Dataset',
          name: 'Example dataset',
        },
      ],
    }

    await service.validateEntities(initialCrate, profile)

    const crateWithContactMissingEmail = {
      '@graph': [
        {
          '@id': './',
          '@type': 'Dataset',
          name: 'Example dataset',
          datasetContact: [{ '@id': '#contact' }],
        },
        {
          '@id': '#contact',
          '@type': 'datasetContact',
          name: 'Ada Example',
          datasetContactName: 'Ada Example',
        },
      ],
    }

    const errors = await service.validateEntities(crateWithContactMissingEmail, profile)

    expect((service as any).getLastRunMode()).toBe('incremental')
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityId: '#contact',
          entityType: 'datasetContact',
          fieldName: 'datasetContactEmail',
          errorCode: 'REQUIRED_NOT_SET',
        }),
      ]),
    )
  })

  it('revalidates non-root entities when the complete profile adds required rules', async () => {
    const service = createService()
    const crateWithContactMissingEmail = {
      '@graph': [
        {
          '@id': './',
          '@type': 'Dataset',
          name: 'Example dataset',
          datasetContact: [{ '@id': '#contact' }],
        },
        {
          '@id': '#contact',
          '@type': 'datasetContact',
          name: 'Ada Example',
          datasetContactName: 'Ada Example',
        },
      ],
    }

    const initialErrors = await service.validateEntities(
      crateWithContactMissingEmail,
      baseProfileWithoutContactRules,
    )

    expect(initialErrors).toBeUndefined()

    ;(service as any).appStateService.completeProfile = profile

    const errors = await service.validateEntities(
      crateWithContactMissingEmail,
      baseProfileWithoutContactRules,
    )

    expect((service as any).getLastRunMode()).toBe('full')
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityId: '#contact',
          entityType: 'datasetContact',
          fieldName: 'datasetContactEmail',
          errorCode: 'REQUIRED_NOT_SET',
        }),
      ]),
    )
  })

  it('returns cached errors when neither entities nor profiles changed', async () => {
    const service = createService()
    const crate = {
      '@graph': [
        {
          '@id': '#contact',
          '@type': 'datasetContact',
          name: 'Ada Example',
        },
      ],
    }

    const initialErrors = await service.validateEntities(crate, profile)
    const cachedErrors = await service.validateEntities(crate, profile)

    expect((service as any).getLastRunMode()).toBe('cached')
    expect(cachedErrors).toEqual(initialErrors)
  })

  it('replaces only targeted entity errors and preserves unrelated errors', async () => {
    const service = createService()
    const initialCrate = {
      '@graph': [
        { '@id': '#first', '@type': 'datasetContact', name: 'Ada Example' },
        { '@id': '#second', '@type': 'datasetContact', name: 'Grace Example' },
      ],
    }

    await service.validateEntities(initialCrate, profile)

    const correctedCrate = {
      '@graph': [
        {
          '@id': '#first',
          '@type': 'datasetContact',
          name: 'Ada Example',
          datasetContactEmail: 'ada@example.test',
        },
        { '@id': '#second', '@type': 'datasetContact', name: 'Grace Example' },
      ],
    }

    const errors = await service.validateEntitiesTargeted(
      correctedCrate,
      profile,
      new Set(['#first']),
    )

    expect((service as any).getLastRunMode()).toBe('incremental')
    expect(errors).toEqual([
      expect.objectContaining({
        entityId: '#second',
        fieldName: 'datasetContactEmail',
        errorCode: 'REQUIRED_NOT_SET',
      }),
    ])
  })

  it('aborts an older validation run before applying the latest result', async () => {
    const service = createService()
    const slowCrate = {
      '@graph': Array.from({ length: 76 }, (_value, index) => ({
        '@id': `#entity-${index}`,
        '@type': 'Dataset',
        name: `Entity ${index}`,
      })),
    }

    const staleRun = service.validateEntities(slowCrate, profile)
    const staleExpectation = expect(staleRun).rejects.toMatchObject({ name: 'AbortError' })
    const latestErrors = await service.validateEntities(
      { '@graph': [{ '@id': './', '@type': 'Dataset' }] },
      profile,
    )

    await staleExpectation
    expect(latestErrors).toEqual([
      expect.objectContaining({
        entityId: './',
        fieldName: 'name',
        errorCode: 'REQUIRED_NOT_SET',
      }),
    ])
    expect((service as any).getLastRunMode()).toBe('full')
  })

  it('reports a relative File entity whose local payload is missing', async () => {
    const service = createService()
    ;(service as any).fileService.exists.mockImplementation(async (uri: { id: string }) =>
      uri.id !== 'data/renamed.csv',
    )

    const errors = await service.validateEntities({
      '@graph': [
        { '@id': './', '@type': 'Dataset', name: 'Example dataset' },
        { '@id': 'data/renamed.csv', '@type': 'File', name: 'Renamed data' },
      ],
    }, profile)

    expect(errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entityId: 'data/renamed.csv',
        fieldName: '@id',
        errorCode: 'LOCAL_PAYLOAD_NOT_FOUND',
      }),
    ]))
  })

  describe('URI-encoded local payloads', () => {
    const fs = require('node:fs') as typeof import('node:fs')
    const os = require('node:os') as typeof import('node:os')
    const path = require('node:path') as typeof import('node:path')
    const URI = require('@theia/core/lib/common/uri').default
    let workspacePath: string

    beforeEach(() => {
      workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-validation-'))
    })

    afterEach(() => {
      fs.rmSync(workspacePath, { recursive: true, force: true })
    })

    function createFilesystemService(): any {
      const service = createService()
      service.workspaceService.tryGetRoots.mockReturnValue([
        { resource: URI.fromFilePath(workspacePath) },
      ])
      service.fileService.exists.mockImplementation(async (uri: any) =>
        fs.existsSync(uri.path.fsPath()),
      )
      return service
    }

    it.each([
      'árvíztűrő tükörfúrógép',
      'folder with spaces',
      '100% complete',
      'literal%20name',
      'literal%C3%A1name',
      'hash#and?question',
    ])('accepts existing folders and files named %s after metadata edits', async (folder) => {
      const file = `${folder}.txt`
      const folderPath = path.join(workspacePath, folder)
      const filePath = path.join(folderPath, file)
      // Windows cannot create names containing '?'; simulate that payload in FileService.
      const virtualFilesystem = process.platform === 'win32' && folder.includes('?')
      if (!virtualFilesystem) {
        fs.mkdirSync(folderPath)
        fs.writeFileSync(filePath, 'example')
      }
      const folderId = `${encodeURIComponent(folder)}/`
      const fileId = `${folderId}${encodeURIComponent(file)}`
      const crate = {
        '@graph': [
          { '@id': './', '@type': 'Dataset', name: 'Root' },
          { '@id': folderId, '@type': 'Dataset', name: folder },
          { '@id': fileId, '@type': 'File', name: file },
        ],
      }
      const service = createFilesystemService()
      let virtualFileExists = true
      if (virtualFilesystem) {
        service.fileService.exists.mockImplementation(async (uri: any) => {
          const localPath = path.resolve(uri.path.fsPath())
          if (localPath === folderPath) return true
          if (localPath === filePath) return virtualFileExists
          return fs.existsSync(localPath)
        })
      }

      expect(await service.validateEntities(crate, profile)).toBeUndefined()
      crate['@graph'][0].name = 'Updated title'
      expect(await service.validateEntitiesTargeted(crate, profile, ['./'])).toBeUndefined()
      expect(await service.validateEntities(crate, profile)).toBeUndefined()
      expect(crate['@graph'][2]['@id']).toBe(fileId)

      if (virtualFilesystem) virtualFileExists = false
      else fs.unlinkSync(filePath)
      const errors = await service.validateEntities(crate, profile)
      expect(errors).toEqual([
        expect.objectContaining({
          entityId: fileId,
          errorCode: 'LOCAL_PAYLOAD_NOT_FOUND',
          error: expect.stringContaining(`${folder}/${file}`),
        }),
      ])
    })

    it('accepts an unencoded local path containing a literal percent sign', async () => {
      fs.writeFileSync(path.join(workspacePath, '100%.txt'), 'example')
      const service = createFilesystemService()

      expect(await service.validateEntities({
        '@graph': [{ '@id': '100%.txt', '@type': 'File', name: 'Percent file' }],
      }, profile)).toBeUndefined()
    })

    it('keeps decoded relative paths within the workspace', () => {
      const service = createFilesystemService()
      const root = URI.fromFilePath(workspacePath)

      expect(service.toLocalPayloadUri(root, '%2E%2E/outside.txt')).toBeUndefined()
      expect(service.toLocalPayloadUri(root, '%2E%2E%2Foutside.txt')).toBeUndefined()
    })
  })

  it('rechecks local payloads when metadata validation is cached', async () => {
    const service = createService()
    const crate = {
      '@graph': [
        { '@id': './', '@type': 'Dataset', name: 'Example dataset' },
        { '@id': 'data.csv', '@type': 'File', name: 'Data' },
      ],
    }

    expect(await service.validateEntities(crate, profile)).toBeUndefined()
    ;(service as any).fileService.exists.mockImplementation(async (uri: { id: string }) =>
      uri.id !== 'data.csv',
    )

    const errors = await service.validateEntities(crate, profile)

    expect((service as any).getLastRunMode()).toBe('cached')
    expect(errors).toEqual([
      expect.objectContaining({
        entityId: 'data.csv',
        errorCode: 'LOCAL_PAYLOAD_NOT_FOUND',
      }),
    ])
  })

  it('checks relative Dataset folders but ignores remote and fragment entities', async () => {
    const service = createService()
    ;(service as any).fileService.exists.mockResolvedValue(false)

    const errors = await service.validateEntities({
      '@graph': [
        { '@id': 'missing-folder/', '@type': 'Dataset', name: 'Folder' },
        { '@id': 'https://example.test/data.csv', '@type': 'File', name: 'Remote file' },
        { '@id': '#file', '@type': 'File', name: 'Contextual file' },
      ],
    }, profile)

    expect(errors?.filter((error: any) => error.errorCode === 'LOCAL_PAYLOAD_NOT_FOUND')).toEqual([
      expect.objectContaining({ entityId: 'missing-folder/' }),
    ])
  })

  it('reports a missing absolute local File source', async () => {
    const service = createService()
    ;(service as any).fileService.exists.mockResolvedValue(false)

    const errors = await service.validateEntities({
      '@graph': [
        { '@id': 'C:\\Pictures\\old-name.jpg', '@type': 'File', name: 'Old name' },
      ],
    }, profile)

    expect(errors).toEqual([
      expect.objectContaining({
        entityId: 'C:\\Pictures\\old-name.jpg',
        errorCode: 'LOCAL_PAYLOAD_NOT_FOUND',
      }),
    ])
  })

  it('accepts an existing absolute fallback when the relative File ID is absent', async () => {
    const service = createService()
    ;(service as any).fileService.exists.mockImplementation(async (uri: { id?: string; toString?: () => string }) =>
      uri.toString?.().includes('Pictures/source.jpg') ?? false,
    )

    const errors = await service.validateEntities({
      '@graph': [
        {
          '@id': 'imported_resources/source.jpg',
          '@type': 'File',
          name: 'Source',
          contentUrl: 'C:\\Pictures\\source.jpg',
        },
      ],
    }, profile)

    expect(errors).toBeUndefined()
  })
})

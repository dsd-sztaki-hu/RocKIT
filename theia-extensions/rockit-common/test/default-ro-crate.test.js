// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const assert = require('node:assert/strict')

const {
  createDefaultRoCrateWorkspace,
  withDefaultIgnoredEntries,
} = require('../lib/common/default-ro-crate')
const { encodePathEntityId } = require('../lib/common/path-entity-id')
const {
  findMissingRoCrateEntityNames,
  repairMissingRoCrateEntityNames,
} = require('../lib/common/ro-crate-entity-name')
const { serializeJsonObject } = require('../lib/browser/utf8-text-file')
const {
  collectRoCrateExportFileReferences,
  isLocalFileReference,
} = require('../lib/common/ro-crate-export-file-references')

async function main() {
  for (const [input, expected] of [
    ['café/東京 file.txt', 'caf%C3%A9/%E6%9D%B1%E4%BA%AC%20file.txt'],
    ['data/"quoted" and \'single\'.txt', 'data/%22quoted%22%20and%20%27single%27.txt'],
    ['data/already%20escaped.txt', 'data/already%20escaped.txt'],
    ['data/partial%20and raw%.txt', 'data/partial%20and%20raw%25.txt'],
  ]) {
    assert.equal(encodePathEntityId(input), expected)
    assert.equal(encodePathEntityId(expected), expected)
  }

  const files = new Map([
    ['readme.txt', { content: 'hello\n', size: 6, mtimeMs: 1700000000000 }],
    ['data/example.txt', { content: 'hello\n', size: 6, mtimeMs: 1700000000000 }],
    ['data/nested/table.csv', { content: 'a,b\n1,2\n', size: 8, mtimeMs: 1700000001000 }],
    ['ro-crate-preview.html', { content: '<html></html>', size: 13, mtimeMs: 1700000002000 }],
    ['ro-crate-preview_files/style.css', { content: 'body {}', size: 7, mtimeMs: 1700000002000 }],
    ['.hidden', { content: 'secret', size: 6, mtimeMs: 1700000003000 }],
  ])
  const directories = new Set(['data', 'data/nested', '.rockit', 'ro-crate-preview_files'])

  const adapter = {
    rootName: 'sample-workspace',
    async listChildren(relativeDirectoryPath) {
      const prefix = relativeDirectoryPath ? `${relativeDirectoryPath}/` : ''
      const children = new Map()
      for (const directory of directories) {
        if (!directory.startsWith(prefix)) continue
        const remainder = directory.slice(prefix.length)
        if (!remainder || remainder.includes('/')) continue
        children.set(remainder, {
          name: remainder,
          relativePath: directory,
          kind: 'directory',
        })
      }
      for (const [filePath, file] of files) {
        if (!filePath.startsWith(prefix)) continue
        const remainder = filePath.slice(prefix.length)
        if (!remainder || remainder.includes('/')) continue
        children.set(remainder, {
          name: remainder,
          relativePath: filePath,
          kind: 'file',
          size: file.size,
          mtimeMs: file.mtimeMs,
        })
      }
      return Array.from(children.values()).sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath),
      )
    },
    async readTextFile(relativeFilePath) {
      assert.equal(relativeFilePath, '.rockit/ignored.txt')
      return 'custom.tmp\nRO-CRATE-METADATA.JSON\n'
    },
  }

  const result = await createDefaultRoCrateWorkspace(adapter)
  assert.equal(result.crate['@context'][0], 'https://w3id.org/ro/crate/1.3/context')
  const graph = result.crate['@graph']
  assert.ok(Array.isArray(graph), 'Expected @graph array')
  assert.equal(
    graph.find((entity) => entity['@id'] === 'ro-crate-metadata.json').conformsTo['@id'],
    'https://w3id.org/ro/crate/1.3',
  )
  for (const entity of graph) {
    for (const property of ['datePublished', 'dateCreated', 'creationDate', 'dateModified', 'description']) {
      assert.equal(
        Object.hasOwn(entity, property),
        false,
        `Generated entity ${entity['@id']} should omit ${property}`,
      )
    }
  }
  assert.ok(graph.some((entity) => entity['@id'] === './'), 'Expected root dataset')
  assert.equal(graph.find((entity) => entity['@id'] === './').name, 'sample workspace')
  assert.ok(graph.some((entity) => entity['@id'] === 'data/'), 'Expected data directory')
  for (const id of ['./', 'ro-crate-metadata.json', 'data/', 'readme.txt']) {
    const entity = graph.find((entry) => entry['@id'] === id)
    assert.ok(entity, `Expected entity ${id}`)
    assert.equal(
      Object.hasOwn(entity, 'directoryLabel'),
      false,
      `Root-level entity ${id} should omit directoryLabel`,
    )
  }
  assert.ok(
    graph.some((entity) => entity['@id'] === 'data/nested/'),
    'Expected nested directory',
  )
  assert.equal(graph.find((entity) => entity['@id'] === 'data/nested/').directoryLabel, 'data/')
  assert.equal(
    graph.find((entity) => entity['@id'] === 'data/nested/table.csv').directoryLabel,
    'data/nested/',
  )
  const file = graph.find((entity) => entity['@id'] === 'data/example.txt')
  assert.equal(file['@type'], 'File')
  assert.equal(file.directoryLabel, 'data/')
  assert.equal(file.encodingFormat, 'text/plain')
  assert.equal(file.contentSize, '6')
  assert.equal(file.hash, undefined)
  const specialPath = 'café folder/"quote" %20 and 東京.txt'
  const specialId = encodePathEntityId(specialPath)
  const specialCrate = await createDefaultRoCrateWorkspace({
    rootName: 'special',
    async listChildren(parent) {
      if (!parent) return [{ name: 'café folder', relativePath: 'café folder', kind: 'directory' }]
      if (parent === 'café folder') return [{ name: '"quote" %20 and 東京.txt', relativePath: specialPath, kind: 'file' }]
      return []
    },
  }, { writeIgnoredFile: false })
  const specialGraph = specialCrate.crate['@graph']
  assert.ok(specialGraph.some((entity) => entity['@id'] === specialId))
  assert.deepEqual(
    specialGraph.find((entity) => entity['@id'] === 'caf%C3%A9%20folder/').hasPart,
    [{ '@id': specialId }],
  )
  assert.ok(!graph.some((entity) => entity['@id'] === '.hidden'), 'Root dotfiles are skipped')
  assert.ok(
    !graph.some((entity) => entity['@id'] === 'ro-crate-preview.html'),
    'Technical preview file is skipped',
  )
  assert.ok(
    !graph.some((entity) => String(entity['@id']).startsWith('ro-crate-preview_files/')),
    'Preview resources are not linked as dataset payload',
  )
  assert.deepEqual(result.summary, {
    directoriesSeen: 2,
    filesSeen: 3,
    graphEntityCount: 7,
  })
  assert.ok(result.ignoredFile, 'Expected ignored file write plan')
  assert.equal(result.ignoredFile.filePath, '.rockit/ignored.txt')
  assert.ok(
    result.ignoredFile.entries.includes('custom.tmp'),
    'Existing ignored entries are preserved',
  )
  assert.equal(
    result.ignoredFile.entries.filter((entry) => entry === 'ro-crate-metadata.json').length,
    1,
    'Default entries are not duplicated case-insensitively',
  )

  const defaults = withDefaultIgnoredEntries(['custom.tmp'])
  assert.ok(defaults.includes('.rockit/'), 'Default ignored entries include .rockit/')
  assert.ok(defaults.includes('custom.tmp'), 'Custom entries survive normalization')

  const crateWithMissingNames = {
    '@graph': [
      { '@id': '#contact', '@type': 'Person' },
      { '@id': 'empty', '@type': 'Thing', name: '   ' },
      { '@id': 'present', '@type': 'Thing', name: 'Present' },
    ],
  }
  const missingNames = findMissingRoCrateEntityNames(crateWithMissingNames)
  assert.deepEqual(missingNames, [
    {
      graphIndex: 0,
      entityId: '#contact',
      entityType: 'Person',
      generatedName: 'contact',
    },
    {
      graphIndex: 1,
      entityId: 'empty',
      entityType: 'Thing',
      generatedName: 'empty',
    },
  ])
  const repairedCrate = repairMissingRoCrateEntityNames(
    crateWithMissingNames,
    missingNames,
  )
  assert.equal(repairedCrate['@graph'][0].name, 'contact')
  assert.equal(repairedCrate['@graph'][1].name, 'empty')
  assert.equal(repairedCrate['@graph'][2].name, 'Present')
  assert.equal(crateWithMissingNames['@graph'][0].name, undefined)

  const serializedCrate = Array.from(
    serializeJsonObject({
      '@context': {
        '@vocab': 'https://schema.org/',
        ex: 'https://example.org/',
      },
      '@graph': [
        {
          '@id': 'ro-crate-metadata.json',
          '@type': 'CreativeWork',
        },
        {
          '@id': './',
          '@type': 'Dataset',
          name: 'Example crate',
        },
      ],
    }),
  ).join('')
  assert.equal(
    serializedCrate,
    `${JSON.stringify(
      {
        '@context': {
          '@vocab': 'https://schema.org/',
          ex: 'https://example.org/',
        },
        '@graph': [
          {
            '@id': 'ro-crate-metadata.json',
            '@type': 'CreativeWork',
          },
          {
            '@id': './',
            '@type': 'Dataset',
            name: 'Example crate',
          },
        ],
      },
      null,
      2,
    )}\n`,
    'Saved RO-Crate metadata is pretty-printed and ends with a newline',
  )
  assert.equal(Array.from(serializeJsonObject({})).join(''), '{}\n')
  assert.equal(
    Array.from(serializeJsonObject({ '@graph': [] })).join(''),
    '{\n  "@graph": []\n}\n',
  )

  const driveFileId = 'gdrive://drive/folder-id/Source/data.csv'
  assert.equal(isLocalFileReference(driveFileId), true)
  const driveReferences = collectRoCrateExportFileReferences({
      '@graph': [
        {
          '@id': driveFileId,
          '@type': 'File',
          name: 'data.csv',
        },
      ],
    })
  assert.equal(driveReferences.length, 1)
  assert.deepEqual(
    driveReferences[0].sources.find((source) => source.value === driveFileId),
    { kind: 'local', value: driveFileId },
    'Google Drive file entities are treated as readable external sources',
  )

  console.log('rockit-common default RO-Crate test passed')
}

main()

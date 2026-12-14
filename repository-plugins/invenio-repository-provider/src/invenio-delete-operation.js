// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

class InvenioDeleteOperation {
  constructor({ clientFactory }) {
    this.clientFactory = clientFactory
  }

  async execute(input, progress = { report() {} }) {
    const repository = input?.repository
    const target = input?.exportTarget
    if (!repository || typeof repository !== 'object') {
      throw new Error('The InvenioRDM repository configuration is missing.')
    }
    if (!target || typeof target !== 'object') {
      throw new Error('The InvenioRDM export target is missing.')
    }
    const recordId = typeof target.pid === 'string' ? target.pid.trim() : ''
    if (!recordId) throw new Error('The InvenioRDM record ID is missing from the export target.')
    const client = this.clientFactory(repository)
    progress.report({ message: `Checking InvenioRDM draft ${recordId}...` })
    if (await client.hasPublishedRecord(recordId)) {
      throw new Error('This InvenioRDM record is published. Only unpublished records can be deleted from RocKIT.')
    }
    const draft = await client.getDraft(recordId)
    if (draft?.is_published !== false) {
      throw new Error('Only unpublished InvenioRDM draft records can be deleted from RocKIT.')
    }
    progress.report({ message: `Deleting InvenioRDM draft ${recordId}...` })
    await client.deleteDraft(recordId)
    return { providerId: 'invenio', remoteId: recordId, deleted: true }
  }
}

module.exports = { InvenioDeleteOperation }

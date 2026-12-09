// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

class InvenioValidateOperation {
  constructor({ clientFactory }) {
    this.clientFactory = clientFactory
  }

  async execute(input) {
    const repository = input?.repository
    if (!repository || typeof repository !== 'object') {
      throw new Error('The InvenioRDM repository configuration is missing.')
    }
    await this.clientFactory(repository).listUserRecords()
    return { providerId: 'invenio', valid: true, userName: 'InvenioRDM' }
  }
}

module.exports = { InvenioValidateOperation }

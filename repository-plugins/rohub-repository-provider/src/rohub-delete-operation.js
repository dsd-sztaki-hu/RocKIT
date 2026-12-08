// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
const { RohubLinkOperation } = require('./rohub-link-operation')

class RohubDeleteOperation extends RohubLinkOperation {
  constructor(options) {
    super(options)
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.pollIntervalMs = options.pollIntervalMs ?? 2000
    this.maxJobPolls = options.maxJobPolls ?? 900
  }

  async execute(input, progress = { report() {} }) {
    const repository = this.object(input?.repository)
    const target = this.object(input?.exportTarget)
    if (!repository?.id || !repository.baseUrl) throw new Error('The ROHub repository configuration is missing.')
    const id = this.extractIdentifier(this.text(target?.pid) || '')
    if (!id || id === this.text(target?.importJobId)?.toLowerCase()) {
      throw new Error('Delete requires the Research Object ID, not an import job ID. Link the existing Research Object first.')
    }
    if ((target.repositoryId && target.repositoryId !== repository.id) ||
        (target.repository && this.normalizeBaseUrl(target.repository).toLowerCase() !== this.normalizeBaseUrl(repository.baseUrl).toLowerCase())) {
      throw new Error('The selected ROHub export belongs to a different repository configuration.')
    }
    const client = this.clientFactory(repository)
    const token = () => this.authentication.accessToken(input)
    progress.report({ messageKey: 'deletingRohubObject', message: 'Deleting ROHub Research Object {0}...', messageArgs: [id] })
    const result = await client.deleteResearchObject(id, await token())
    const jobId = this.text(result?.identifier)
    if (!jobId) throw new Error('ROHub did not return a deletion job ID. The local link was kept; check the remote Research Object before retrying.')
    for (let attempt = 0; attempt < this.maxJobPolls; attempt++) {
      const job = await client.getJob(jobId, await token())
      const status = this.text(job?.status)?.toUpperCase()
      if (status === 'SUCCESS') {
        progress.report({ messageKey: 'rohubObjectDeleted', message: 'ROHub Research Object deleted.' })
        // The caller removes export history/mappings only after this succeeds.
        return { providerId: 'rohub', remoteId: id, deleted: true, deletionJobId: jobId }
      }
      if (['FAILURE', 'REVOKED', 'WARNING'].includes(status)) {
        throw new Error(`ROHub deletion job ${jobId} did not complete successfully: ${JSON.stringify(job.output ?? job.error ?? status)}`)
      }
      if (!['PENDING', 'STARTED', 'RETRY', 'PROGRESS', 'RECEIVED', 'RUNNING'].includes(status)) {
        throw new Error(`ROHub returned an unrecognized deletion job status: ${status || '(missing)'}. The local link was kept.`)
      }
      progress.report({ messageKey: 'waitingRohubDeletion', message: 'Waiting for ROHub deletion ({0})...', messageArgs: [status.toLowerCase()] })
      if (attempt + 1 < this.maxJobPolls) await this.sleep(this.pollIntervalMs)
    }
    throw new Error(`ROHub deletion job ${jobId} is still running. The local link was kept; check ROHub before retrying.`)
  }
}

module.exports = { RohubDeleteOperation }

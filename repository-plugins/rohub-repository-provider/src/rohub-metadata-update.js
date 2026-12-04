// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
const { readCrateMetadata, meaningful, authorsFromApi, keywordsFromApi, nameKey, urlKey, sameSet, sameAuthors, personMatches } = require('./rohub-metadata')
const { withRepositoryInput } = require('./repository-progress')

class UpdateCancelled extends Error {}
const licenseMatches = (actual, expected) => {
  const keys = value => typeof value === 'string' ? [urlKey(value)] : [value?.identifier, value?.url].filter(Boolean).map(urlKey)
  const a = keys(actual), b = keys(expected)
  return !a.length && !b.length || a.some(value => b.includes(value))
}

class RohubMetadataUpdate {
  constructor({ client, id, token, ui, progress = { report() {} }, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    Object.assign(this, { client, id, token, ui, progress, sleep })
  }
  async input(options) {
    if (!this.ui?.showInputBox) throw new Error(options.prompt)
    const answer = await withRepositoryInput(this.progress, () => this.ui.showInputBox(options))
    if (answer === undefined) throw new UpdateCancelled()
    if (options.validateInput?.(answer)) throw new Error(options.validateInput(answer))
    return answer.trim()
  }
  async choose(items, options) {
    if (!this.ui?.showQuickPick) throw new Error(options.placeHolder)
    const result = await withRepositoryInput(this.progress, () => this.ui.showQuickPick(items, options))
    if (result === undefined) throw new UpdateCancelled()
    return result
  }
  async prepare(local, ro, options = {}) {
    // Optional native fields follow the local crate, including removals. This
    // removes associations, not the people/licence records in ROHub's library.
    local = { ...local, authors: local.authors || [], keywords: local.keywords || [], license: local.license ?? null }
    const suppliedTitle = local.title !== undefined ? local.title : ro.title
    const title = meaningful(suppliedTitle) ? suppliedTitle : await this.input({ title: 'ROHub title',
      prompt: 'Enter a meaningful title for this Research Object.', ignoreFocusOut: true,
      validateInput: v => meaningful(v) ? undefined : 'A meaningful title is required.' })
    const supplied = local.description !== undefined ? local.description : ro.description
    const description = meaningful(supplied) ? supplied : await this.input({ title: 'ROHub description',
      prompt: 'Enter a meaningful description for this Research Object. ROHub requires it even when imported annotations contain a description.',
      value: '', ignoreFocusOut: true, validateInput: v => meaningful(v) ? undefined : 'A meaningful description is required.' })
    const available = await this.client.listResearchAreas(await this.token())
    const byName = new Map(available.map(v => [v.name.toLowerCase(), v.name]))
    const requested = options.researchAreas ?? local.researchAreas ?? ro.research_areas ?? []
    if (!Array.isArray(requested)) throw new Error('ROHub research areas must be a list of selected names.')
    let areas = requested.map(v => byName.get(String(v).toLowerCase()))
    if ((!areas.length || areas.some(v => !v)) && options.researchAreas === undefined) {
      const existing = (ro.research_areas || []).map(v => byName.get(String(v).toLowerCase()))
      if (existing.length && existing.every(Boolean)) areas = existing
    }
    if (!areas.length || areas.some(v => !v)) {
      const selected = await this.choose(available.map(v => ({ label: v.name,
        picked: (ro.research_areas || []).includes(v.name) })), { title: 'ROHub research areas', canPickMany: true,
        placeHolder: 'Select at least one research area for this Research Object', ignoreFocusOut: true })
      areas = selected.map(v => v.label)
      if (!areas.length) throw new Error('Select at least one ROHub research area. No remote changes were made.')
    }
    const core = { title, description, research_areas: [...new Set(areas)] }
    this.plan = { core, coreChanged: title !== ro.title || description !== ro.description || !sameSet(core.research_areas, ro.research_areas || []) }
    if (local.authors !== undefined) {
      const existing = authorsFromApi(await this.client.getAuthors(this.id, await this.token()))
      const people = []
      this.plan.skippedAuthors = []
      for (const author of local.authors) {
        const person = await this.resolveAuthor(author, existing)
        if (person) people.push(person)
      }
      if (this.plan.skippedAuthors.length) {
        for (const user of existing) {
          if (!people.some(person => person.user.identifier === user.identifier)) people.push({ source: user, user })
        }
      }
      const unique = new Set()
      this.plan.people = people.filter(v => {
        const key = v.user.identifier
        if (unique.has(key)) return false
        unique.add(key); return true
      })
      this.plan.authorsChanged = !sameAuthors(this.plan.people.map(v => v.user), existing)
    }
    if (local.keywords !== undefined) {
      this.plan.keywords = [...new Set(local.keywords)]
      this.plan.keywordsChanged = !sameSet(this.plan.keywords, keywordsFromApi(await this.client.getKeywords(this.id, await this.token())))
    }
    if (local.license !== undefined) {
      const existing = await this.client.getLicense(this.id, await this.token())
      const current = existing?.identifier || existing?.url || null
      let license = local.license
      if (license && urlKey(license) === urlKey(current)) this.plan.license = { identifier: existing.identifier, url: existing.url || license }
      else if (license) {
        const catalogue = await this.client.listLicenses(await this.token())
        const match = catalogue.find(v => String(v.identifier).toLowerCase() === String(license).toLowerCase()) ||
          catalogue.find(v => !v.custom && urlKey(v.url) === urlKey(license)) || catalogue.find(v => urlKey(v.url) === urlKey(license))
        if (match) this.plan.license = match
        else this.plan.skippedLicense = license
      } else this.plan.license = null
      this.plan.licenseChanged = !this.plan.skippedLicense && !licenseMatches(existing, this.plan.license)
    }
    return this.plan
  }
  async resolveAuthor(author, current) {
    if (author.type === 'Organization') {
      this.plan.skippedAuthors.push({
        name: author.name,
        reason: 'ROHub native authors support people only; the organisation remains in the RO-Crate annotation',
      })
      return undefined
    }
    const matches = current.filter(v => personMatches(author, v))
    if (matches.length === 1) return { source: author, user: matches[0] }
    const candidates = new Map(matches.map(user => [user.identifier, user]))
    const searches = author.orcid || author.email ? [author.orcid, author.email].filter(Boolean) : [author.name]
    for (const search of matches.length > 1 ? [] : searches) {
      for (const user of authorsFromApi(await this.client.searchUsers(search, await this.token()))) {
        if (personMatches(author, user)) candidates.set(user.identifier, user)
      }
    }
    if (candidates.size === 1) return { source: author, user: [...candidates.values()][0] }
    this.plan.skippedAuthors.push({
      name: author.name,
      reason: matches.length > 1 || candidates.size > 1 ? 'Multiple matching ROHub people' : 'No matching ROHub person',
    })
    return undefined
  }
  async apply(progress) {
    let count = 0
    const p = this.plan
    if (p.coreChanged) { progress.report({ messageKey: 'updatingRohubCore', message: 'Updating ROHub title, description and research areas...' }); await this.client.updateResearchObject(this.id, p.core, await this.token()); count++ }
    if (p.coreChanged) {
      const stored = await this.client.getResearchObject(this.id, await this.token())
      if (stored.title !== p.core.title || stored.description !== p.core.description || !sameSet(stored.research_areas || [], p.core.research_areas)) {
        throw new Error('ROHub did not retain the native title, description or research areas. Author and file changes were not started.')
      }
    }
    if (p.authorsChanged) {
      progress.report({ messageKey: 'updatingRohubAuthors', message: 'Updating ROHub authors...' })
      const ids = p.people.map(v => v.user.identifier)
      if (new Set(ids).size !== ids.length) throw new Error('Multiple local authors resolve to the same ROHub person.')
      await this.client.setAuthors(this.id, ids, await this.token()); count++
    }
    if (p.keywordsChanged) { progress.report({ messageKey: 'updatingRohubKeywords', message: 'Updating ROHub keywords...' }); await this.client.setKeywords(this.id, p.keywords, await this.token()); count++ }
    if (p.licenseChanged) { progress.report({ messageKey: 'updatingRohubLicence', message: 'Updating ROHub licence...' }); await this.client.setLicense(this.id, p.license?.identifier, await this.token()); count++ }
    return count
  }
  async verify(progress, changed) {
    const p = this.plan
    progress.report({ messageKey: 'verifyingRohubMetadata', message: 'Verifying ROHub metadata and generated RO-Crate...' })
    let mismatch
    for (let attempt = 0; attempt < 3; attempt++) {
      mismatch = []
      const ro = await this.client.getResearchObject(this.id, await this.token())
      if (ro.title !== p.core.title || ro.description !== p.core.description || !sameSet(ro.research_areas || [], p.core.research_areas)) mismatch.push('native title/description/research areas')
      if (p.people && !sameAuthors(authorsFromApi(await this.client.getAuthors(this.id, await this.token())), p.people.map(v => v.user))) mismatch.push('native authors')
      if (p.keywords && !sameSet(keywordsFromApi(await this.client.getKeywords(this.id, await this.token())), p.keywords)) mismatch.push('native keywords')
      if (p.license !== undefined) {
        const value = await this.client.getLicense(this.id, await this.token())
        if (!licenseMatches(value, p.license)) mismatch.push('native licence')
      }
      const generated = await readCrateMetadata(await this.client.downloadCrateMetadata(this.id, await this.token()))
      if (!generated.titles.includes(p.core.title)) mismatch.push('RO-Crate title')
      if (!generated.descriptions.includes(p.core.description)) mismatch.push('RO-Crate description')
      if (p.people) {
        const expected = p.people.map(v => ({ ...v.source, name: v.user.name || v.source.name }))
        const actual = generated.authors || []
        if (!expected.every(v => actual.some(a => personMatches(v, a) || nameKey(v.name) === nameKey(a.name))) ||
            !actual.every(a => expected.some(v => personMatches(v, a) || nameKey(v.name) === nameKey(a.name)))) mismatch.push('RO-Crate authors')
      }
      if (p.keywords && !sameSet(generated.keywords || [], p.keywords)) mismatch.push('RO-Crate keywords')
      if (p.license !== undefined && !licenseMatches(generated.license, p.license)) mismatch.push('RO-Crate licence')
      if (!mismatch.length) return generated
      if (!changed) break
      if (attempt < 2) await this.sleep(500 * (attempt + 1))
    }
    const detail = mismatch.every(v => v.startsWith('RO-Crate'))
      ? 'ROHub retained the native values, but its generated RO-Crate still differs'
      : 'ROHub update could not be verified'
    throw new Error(`${detail}: ${mismatch.join(', ')}. The export has not been marked successful.`)
  }
}

module.exports = { RohubMetadataUpdate, UpdateCancelled }

// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
const { readCrateMetadata, meaningful, authorsFromApi, keywordsFromApi, nameKey, urlKey, orcid, sameSet, sameAuthors, personMatches } = require('./rohub-metadata')

class UpdateCancelled extends Error {}
const licenseMatches = (actual, expected) => {
  const keys = value => typeof value === 'string' ? [urlKey(value)] : [value?.identifier, value?.url].filter(Boolean).map(urlKey)
  const a = keys(actual), b = keys(expected)
  return !a.length && !b.length || a.some(value => b.includes(value))
}

class RohubMetadataUpdate {
  constructor({ client, id, token, ui, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    Object.assign(this, { client, id, token, ui, sleep })
  }
  async input(options) {
    if (!this.ui?.showInputBox) throw new Error(options.prompt)
    const answer = await this.ui.showInputBox(options)
    if (answer === undefined) throw new UpdateCancelled()
    if (options.validateInput?.(answer)) throw new Error(options.validateInput(answer))
    return answer.trim()
  }
  async choose(items, options) {
    if (!this.ui?.showQuickPick) throw new Error(options.placeHolder)
    const result = await this.ui.showQuickPick(items, options)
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
      for (const author of local.authors) people.push(await this.resolveAuthor(author, existing))
      const unique = new Set()
      this.plan.people = people.filter(v => {
        const key = v.user?.identifier || v.create.user_id.toLowerCase()
        if (unique.has(key)) return false
        unique.add(key); return true
      })
      this.plan.authorsChanged = this.plan.people.some(v => !v.user) || !sameAuthors(this.plan.people.map(v => v.user), existing)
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
        if (!match) throw new Error(`The root dataset’s licence is not in ROHub’s licence catalogue: ${license}`)
        this.plan.license = match
      } else this.plan.license = null
      this.plan.licenseChanged = !licenseMatches(existing, this.plan.license)
    }
    return this.plan
  }
  async resolveAuthor(author, current) {
    const matches = current.filter(v => personMatches(author, v))
    if (matches.length === 1) return { source: author, user: matches[0] }
    let identity = { ...author }
    if (!identity.email && !identity.orcid) {
      const candidates = authorsFromApi(await this.client.searchUsers(author.name, await this.token()))
      if (candidates.length) {
        const selected = await this.choose([...candidates.map(user => ({ label: user.name, description: user.username || user.orcid_identifier, user })),
          { label: 'Enter an email address or ORCID', manual: true }], { title: `ROHub author: ${author.name}`,
          placeHolder: 'Choose the matching ROHub person, or identify the author by email/ORCID', ignoreFocusOut: true })
        if (selected.user) return { source: author, user: selected.user }
      }
      const answer = await this.input({ title: `Identify author: ${author.name}`,
        prompt: 'Enter this author’s email address or ORCID so ROHub can identify the person.', ignoreFocusOut: true,
        validateInput: v => orcid(v) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()) ? undefined : 'Enter an email address or ORCID.' })
      identity = { ...identity, ...(orcid(answer) ? { orcid: orcid(answer) } : { email: answer }) }
    }
    for (const search of [identity.orcid, identity.email].filter(Boolean)) {
      const candidates = authorsFromApi(await this.client.searchUsers(search, await this.token())).filter(v => personMatches(identity, v))
      if (candidates.length === 1) return { source: author, user: candidates[0] }
      if (candidates.length > 1) {
        const selected = await this.choose(candidates.map(user => ({ label: user.name, description: user.username, user })),
          { title: `ROHub author: ${author.name}`, placeHolder: 'Choose the matching ROHub account', ignoreFocusOut: true })
        return { source: author, user: selected.user }
      }
    }
    return { source: author, create: { display_name: author.name, user_id: identity.orcid || identity.email,
      ...(identity.email ? { email: identity.email } : {}), ...(identity.orcid ? { orcid_identifier: identity.orcid.split('/').pop() } : {}),
      ...(identity.affiliation ? { affiliation: identity.affiliation } : {}) } }
  }
  async apply(progress) {
    let count = 0
    const p = this.plan
    if (p.coreChanged) { progress.report({ message: 'Updating ROHub title, description and research areas...' }); await this.client.updateResearchObject(this.id, p.core, await this.token()); count++ }
    if (p.coreChanged) {
      const stored = await this.client.getResearchObject(this.id, await this.token())
      if (stored.title !== p.core.title || stored.description !== p.core.description || !sameSet(stored.research_areas || [], p.core.research_areas)) {
        throw new Error('ROHub did not retain the native title, description or research areas. Author and file changes were not started.')
      }
    }
    if (p.authorsChanged) {
      progress.report({ message: 'Updating ROHub authors...' })
      for (const person of p.people) if (!person.user) {
        const created = await this.client.createExternalUser(person.create, await this.token())
        if (!created?.identifier) throw new Error('ROHub did not return an ID for the new author.')
        person.user = { ...created, identifier: created.identifier, name: created.display_name || person.source.name,
          email: person.create.email, orcid: orcid(person.create.orcid_identifier) }
      }
      const ids = p.people.map(v => v.user.identifier)
      if (new Set(ids).size !== ids.length) throw new Error('Multiple local authors resolve to the same ROHub person.')
      await this.client.setAuthors(this.id, ids, await this.token()); count++
    }
    if (p.keywordsChanged) { progress.report({ message: 'Updating ROHub keywords...' }); await this.client.setKeywords(this.id, p.keywords, await this.token()); count++ }
    if (p.licenseChanged) { progress.report({ message: 'Updating ROHub licence...' }); await this.client.setLicense(this.id, p.license?.identifier, await this.token()); count++ }
    return count
  }
  async verify(progress, changed) {
    const p = this.plan
    progress.report({ message: 'Verifying ROHub metadata and generated RO-Crate...' })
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

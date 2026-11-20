// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0
const { sameSet, meaningful } = require('./rohub-metadata')

async function prepareRohubExport({ vscode, client, token, metadata }) {
  const available = await client.listResearchAreas(await token())
  const names = new Set(available.map(v => v.name))
  if (!names.size) throw new Error('ROHub returned no research areas. Export has not started.')
  const values = await vscode.commands.executeCommand('rockit.repositories.promptRequiredMetadata', {
    kind: 'form', title: 'Export to ROHub', acceptLabel: 'Export',
    description: 'Review the Research Object details before uploading. These fields configure ROHub; your local RO-Crate stays unchanged. The signed-in account remains the owner.',
    fields: [
      { id: 'title', label: 'Title', type: 'text', required: true, defaultValue: metadata.title || '' },
      { id: 'description', label: 'Description', type: 'textarea', required: true,
        defaultValue: meaningful(metadata.description) ? metadata.description : '',
        description: 'Enter a meaningful description. ROHub requires this separately from the annotations imported from your crate.' },
      { id: 'researchAreas', label: 'Research areas', type: 'multiselect', required: true, searchable: true,
        defaultValues: (metadata.researchAreas || []).filter(v => names.has(v)),
        options: [...names].map(name => ({ value: name, label: name })) },
      { id: 'accessMode', label: 'Access mode', type: 'select', required: true, defaultValue: 'PUBLIC',
        description: 'Applied after ZIP import. During import, ROHub uses its default access mode.',
        options: ['PUBLIC', 'PRIVATE', 'OPEN'].map(value => ({ value, label: value.charAt(0) + value.slice(1).toLowerCase() })) },
      { id: 'editors', label: 'Editors (optional)', type: 'text',
        description: 'Enter existing ROHub usernames, separated by commas. Editors can modify this Research Object. Leave empty to keep the imported permissions.' },
    ],
  })
  if (!values) return undefined
  if (!meaningful(values.title) || values.title.trim().length > 250 || !meaningful(values.description)) {
    throw new Error('A meaningful title (up to 250 characters) and description are required. Export has not started.')
  }
  if (!Array.isArray(values.researchAreas) || !values.researchAreas.length || values.researchAreas.some(v => !names.has(v))) {
    throw new Error('Select at least one valid ROHub research area. Export has not started.')
  }
  if (!['PUBLIC', 'PRIVATE', 'OPEN'].includes(values.accessMode)) throw new Error('Choose a valid ROHub access mode. Export has not started.')
  const editors = [...new Set(String(values.editors || '').split(',').map(v => v.trim()).filter(Boolean))]
  for (const name of editors) {
    const users = await client.searchUsers(name, await token())
    const matches = users.filter(v => !v.other && v.username === name)
    if (matches.length !== 1) throw new Error(`Could not identify the ROHub editor '${name}'. Enter an exact existing username. Export has not started.`)
  }
  return { title: values.title.trim(), description: values.description.trim(),
    research_areas: [...new Set(values.researchAreas)], access_mode: values.accessMode,
    ...(editors.length ? { editors } : {}) }
}

function verifyRohubExport(ro, expected) {
  const usernames = (ro.editors || []).map(v => typeof v === 'string' ? v : v.username)
  if (ro.title !== expected.title || ro.description !== expected.description ||
      !sameSet(ro.research_areas || [], expected.research_areas) || ro.access_mode !== expected.access_mode ||
      (expected.editors && !sameSet(usernames, expected.editors))) {
    throw new Error('The ZIP was imported, but ROHub did not retain the selected Research Object details. Check the existing RO before exporting again.')
  }
}

module.exports = { prepareRohubExport, verifyRohubExport }

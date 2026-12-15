// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

const arp = require('../../../theia-extensions/data-repository-manager/src/browser/crosswalks/arp-zenodo-crosswalk.json')
const schemaOrg = require('../../../theia-extensions/data-repository-manager/src/browser/crosswalks/schema-org-zenodo-crosswalk.json')

it('accounts for every target property in both compatible Zenodo crosswalks', () => {
  const converted = new Set([
    'access_right', 'embargo_date', 'creators', 'contributors', 'description',
    'title', 'publication_date', 'upload_type', 'publication_type', 'image_type',
    'keywords', 'subjects', 'language', 'license', 'dates', 'version',
    'references', 'related_identifiers', 'notes', 'method', 'locations',
  ])
  const requiringSeparateHandling = new Set([
    'access_conditions', 'communities', 'conference_acronym', 'conference_dates',
    'conference_place', 'conference_session', 'conference_session_part',
    'conference_title', 'conference_url', 'doi', 'grants', 'imprint_isbn',
    'imprint_place', 'imprint_publisher', 'journal_issue', 'journal_pages',
    'journal_title', 'journal_volume', 'partof_pages', 'partof_title',
    'prereserve_doi', 'thesis_supervisors', 'thesis_university',
  ])
  for (const crosswalk of [arp, schemaOrg]) {
    const fields = crosswalk.crosswalks.canonicalToZenodo.mappings.map(mapping => mapping.target.field)
    expect(fields.filter(field => !converted.has(field) && !requiringSeparateHandling.has(field))).toEqual([])
  }
})

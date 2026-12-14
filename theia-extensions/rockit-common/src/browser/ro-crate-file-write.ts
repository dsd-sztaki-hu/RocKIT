import { nls } from '@theia/core/lib/common'
import type URI from '@theia/core/lib/common/uri'
import type { FileService } from '@theia/filesystem/lib/browser/file-service'
import type { RoCrateHtmlGenerator } from '../common/save-ro-crate-protocol'
import { writeJsonObjectFile, writeUtf8TextFile } from './utf8-text-file'

export const FULL_PREVIEW_ENTITY_LIMIT = 5_000

export async function writeRoCrateFiles(
  fileService: FileService,
  rootUri: URI,
  crate: Record<string, unknown>,
  htmlGenerator: RoCrateHtmlGenerator,
  onGraphProgress?: (worked: number, total: number) => void,
  onPreviewStart?: () => void,
): Promise<{ previewLimited: boolean }> {
  const graph = Array.isArray(crate['@graph']) ? crate['@graph'] : []
  const previewLimited = graph.length > FULL_PREVIEW_ENTITY_LIMIT
  await writeJsonObjectFile(fileService, rootUri.resolve('ro-crate-metadata.json'), crate, onGraphProgress)
  onPreviewStart?.()
  const preview = previewLimited
    ? createLimitedPreview(graph.length)
    : htmlGenerator.generate(crate)
  await writeUtf8TextFile(fileService, rootUri.resolve('ro-crate-preview.html'), preview)
  return { previewLimited }
}

export function createLimitedPreview(entityCount: number): string {
  const locale = nls.isSelectedLocale('hu') ? 'hu' : 'en'
  const title = nls.localize('rockit/roCratePreview/title', 'RO-Crate Preview')
  const entitySummary = nls.localize(
    'rockit/roCratePreview/entitySummary',
    'This crate contains {0} entities.',
    entityCount.toLocaleString(locale),
  )
  const limitedPreview = nls.localize(
    'rockit/roCratePreview/limitedPreview',
    'The full HTML preview was not generated because the crate is too large. See {0}.',
    '<a href="ro-crate-metadata.json">ro-crate-metadata.json</a>',
  )
  return `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><title>${title}</title></head>
<body><h1>${title}</h1><p>${entitySummary}</p>
<p>${limitedPreview}</p></body></html>\n`
}

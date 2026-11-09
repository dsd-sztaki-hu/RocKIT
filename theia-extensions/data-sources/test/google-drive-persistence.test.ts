import URI from '@theia/core/lib/common/uri'
import { AppStateService } from 'app-state/lib/browser/state/app-state-service'
import {
  writeJsonObjectFile,
  writeUtf8TextFile,
} from 'rockit-common/lib/browser'
import { RoCratePersistenceService } from '../../save-ro-crate/src/browser/ro-crate-persistence-service'
import { GOOGLE_DRIVE_AUTO_MERGED_MARKER } from '../src/common/google-drive-oauth-protocol'

jest.mock('@theia/filesystem/lib/browser/file-service', () => ({
  FileService: class FileService {},
}))
jest.mock('rockit-loadmask/lib/browser/loadmask-service', () => ({
  LoadMaskService: class LoadMaskService {},
}))
jest.mock('rockit-common/lib/browser', () => ({
  RoCrateHtmlGenerator: class RoCrateHtmlGenerator {},
  writeJsonObjectFile: jest.fn(),
  writeUtf8TextFile: jest.fn(),
}))

const base = { '@graph': [{ '@id': './', name: 'Original', description: 'Original' }] }
const local = { '@graph': [{ '@id': './', name: 'Local name', description: 'Original' }] }
const merged = { '@graph': [{ '@id': './', name: 'Local name', description: 'Drive description' }] }

describe('Google Drive metadata save', () => {
  beforeEach(() => jest.clearAllMocks())

  test('finishes a successful three-way merge using the loaded crate', async () => {
    const state = new AppStateService()
    state.roCrate = base
    state.setRoCrateSnapshot(base)
    state.roCrate = local
    state.dirty = true

    const generate = jest.fn((crate) => JSON.stringify(crate))
    const dispose = jest.fn()
    const persistence = new RoCratePersistenceService() as any
    persistence.fileService = {}
    persistence.htmlGenerator = { generate }
    persistence.loadMaskService = {
      show: () => ({ update: jest.fn(), dispose }),
    }
    persistence.appStateService = state

    ;(writeJsonObjectFile as jest.Mock).mockImplementation(async () => {
      // The provider uploads the merged file and reloads the exact response.
      state.roCrate = merged
      throw new Error(GOOGLE_DRIVE_AUTO_MERGED_MARKER)
    })
    ;(writeUtf8TextFile as jest.Mock).mockResolvedValue(undefined)

    await expect(
      persistence.write(new URI('gdrive://drive/folder/Dataset'), local),
    ).resolves.toEqual({ previewLimited: false })

    expect(state.roCrate).toEqual(merged)
    expect(state.isRoCrateDirty(state.roCrate)).toBe(false)
    expect(state.dirty).toBe(false)
    expect(generate).toHaveBeenCalledWith(merged)
    expect(writeUtf8TextFile).toHaveBeenCalledWith(
      {},
      new URI('gdrive://drive/folder/Dataset/ro-crate-preview.html'),
      JSON.stringify(merged),
    )
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})

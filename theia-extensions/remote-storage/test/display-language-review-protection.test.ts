/** @jest-environment jsdom */

import 'reflect-metadata'

jest.mock('@theia/core/lib/browser', () => ({ CommonFrontendContribution: class {} }))
jest.mock('ro-crate-editor/lib/browser/ro-crate-editor-widget', () => ({
  RoCrateEditorWidget: class {},
}))
jest.mock('../src/browser/remote-changes-review-service', () => ({
  RemoteChangesReviewService: class {},
}))
jest.mock('@theia/core/lib/common/nls', () => ({
  nls: {
    ...jest.requireActual('@theia/core/lib/common/nls').nls,
    localize: (_key: string, text: string) => text,
    isSelectedLocale: (locale: string) => locale === 'en',
    setLocale: jest.fn(),
  },
}))

import { nls } from '@theia/core/lib/common/nls'
import { RockitCommonFrontendContribution } from '../../rockit-theia-overrides/src/browser/rockit-common-frontend-contribution'

function setup() {
  const contribution = Object.create(RockitCommonFrontendContribution.prototype) as any
  contribution.appState = { dirty: false, isIgnoreListDirty: () => false }
  contribution.remoteReviews = { current: undefined, reopen: jest.fn() }
  contribution.shell = { widgets: [] }
  contribution.saveResourceService = { canSave: () => false }
  contribution.messageService = { warn: jest.fn() }
  contribution.languageQuickPickService = {
    pickDisplayLanguage: jest.fn().mockResolvedValue({ languageId: 'hu' }),
  }
  contribution.confirmRestart = jest.fn().mockResolvedValue(true)
  contribution.windowService = { setSafeToShutDown: jest.fn(), reload: jest.fn() }
  return contribution
}

beforeEach(() => jest.clearAllMocks())

test.each(['ready', 'applying', 'error', 'reloading'])(
  'keeps a %s merge review open without changing locale or reloading', async phase => {
    const contribution = setup()
    contribution.remoteReviews.current = { phase }
    await contribution.configureDisplayLanguage()
    expect(contribution.remoteReviews.reopen).toHaveBeenCalled()
    expect(contribution.languageQuickPickService.pickDisplayLanguage).not.toHaveBeenCalled()
    expect(nls.setLocale).not.toHaveBeenCalled()
    expect(contribution.windowService.setSafeToShutDown).not.toHaveBeenCalled()
    expect(contribution.windowService.reload).not.toHaveBeenCalled()
  },
)

test('protects applied but unsaved merge edits', async () => {
  const contribution = setup()
  contribution.remoteReviews.current = { phase: 'applied' }
  contribution.appState.dirty = true
  await contribution.configureDisplayLanguage()
  expect(contribution.messageService.warn).toHaveBeenCalled()
  expect(contribution.windowService.reload).not.toHaveBeenCalled()
})

test.each(['metadata', 'ignore list', 'file editor'])(
  'protects unsaved %s changes without a merge review', async kind => {
    const contribution = setup()
    if (kind === 'metadata') contribution.appState.dirty = true
    if (kind === 'ignore list') contribution.appState.isIgnoreListDirty = () => true
    if (kind === 'file editor') {
      contribution.shell.widgets = [{}]
      contribution.saveResourceService.canSave = () => true
    }
    await contribution.configureDisplayLanguage()
    expect(contribution.messageService.warn).toHaveBeenCalled()
    expect(nls.setLocale).not.toHaveBeenCalled()
    expect(contribution.windowService.reload).not.toHaveBeenCalled()
  },
)

test.each(['review', 'edits'])('rechecks %s arriving during the restart dialog', async kind => {
  const contribution = setup()
  contribution.confirmRestart.mockImplementation(async () => {
    if (kind === 'review') contribution.remoteReviews.current = { phase: 'ready' }
    else contribution.appState.dirty = true
    return true
  })
  await contribution.configureDisplayLanguage()
  expect(nls.setLocale).not.toHaveBeenCalled()
  expect(contribution.windowService.reload).not.toHaveBeenCalled()
})

test('switches language after review is applied and changes are saved', async () => {
  const contribution = setup()
  contribution.remoteReviews.current = { phase: 'applied' }
  await contribution.configureDisplayLanguage()
  expect(nls.setLocale).toHaveBeenCalledWith('hu')
  expect(contribution.windowService.setSafeToShutDown).toHaveBeenCalledTimes(1)
  expect(contribution.windowService.reload).toHaveBeenCalledTimes(1)
})

test('canceling restart leaves the language and application untouched', async () => {
  const contribution = setup()
  contribution.confirmRestart.mockResolvedValue(false)
  await contribution.configureDisplayLanguage()
  expect(nls.setLocale).not.toHaveBeenCalled()
  expect(contribution.windowService.reload).not.toHaveBeenCalled()
})

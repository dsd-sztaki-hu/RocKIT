import 'reflect-metadata'
import { act } from 'react'
import { RepositoryRequiredMetadataDialog } from './repository-required-metadata-dialog'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

it('supports multiple research areas without changing scalar fields or returning hidden fields', () => {
  const dialog = new RepositoryRequiredMetadataDialog({
    kind: 'form', title: 'Export to ROHub', fields: [
      { id: 'title', label: 'Title', type: 'text', required: true, defaultValue: '  Research title  ' },
      { id: 'areas', label: 'Research areas', type: 'multiselect', required: true, searchable: true,
        defaultValues: ['Biology', 'Chemistry'], options: ['Biology', 'Chemistry'].map(value => ({ value, label: value })) },
      { id: 'access', label: 'Access mode', type: 'select', required: true, defaultValue: 'PRIVATE',
        options: [{ value: 'PRIVATE', label: 'Private' }] },
      { id: 'hidden', label: 'Hidden', type: 'text', required: true, defaultValue: 'Hidden value',
        visibleWhen: { field: 'access', values: ['PUBLIC'] } },
    ],
  }) as any
  act(() => dialog.render())
  expect(dialog.contentNode.querySelector('.ant-select-multiple')).toBeTruthy()
  expect(dialog.contentNode.textContent).toContain('Research areas')
  expect(dialog.contentNode.textContent).not.toContain('Hidden value')
  expect(dialog.value).toEqual({ title: 'Research title', areas: ['Biology', 'Chemistry'], access: 'PRIVATE' })
  act(() => dialog.setValue('areas', []))
  expect(dialog.value).toBeUndefined()
  act(() => dialog.setValue('areas', ['Biology']))
  expect(dialog.value.areas).toEqual(['Biology'])
  act(() => dialog.reactRoot.unmount())
})

it('shows prefilled values in text fields and refreshes them when the crosswalk changes', () => {
  const dialog = new RepositoryRequiredMetadataDialog({
    kind: 'form', title: 'Upload Options', fields: [
      { id: 'crosswalkId', label: 'Metadata Crosswalk', type: 'select', defaultValue: 'none',
        options: [{ value: 'none', label: 'No crosswalk' }, { value: 'zenodo', label: 'Zenodo' }] },
      { id: 'title', label: 'Title', type: 'text', defaultValue: 'Crate title' },
      { id: 'creatorsText', label: 'Creators', type: 'textarea', defaultValue: 'Lovelace, Ada' },
    ],
  }, (field, value) => field === 'crosswalkId' && value === 'zenodo'
    ? { title: 'Mapped title', creatorsText: 'Hopper, Grace' } : undefined) as any
  act(() => dialog.render())
  expect((dialog.contentNode.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('Crate title')
  expect((dialog.contentNode.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Lovelace, Ada')
  act(() => dialog.setValue('crosswalkId', 'zenodo'))
  expect((dialog.contentNode.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('Mapped title')
  expect((dialog.contentNode.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Hopper, Grace')
  expect(dialog.value).toEqual({ crosswalkId: 'zenodo', title: 'Mapped title', creatorsText: 'Hopper, Grace' })
  act(() => dialog.reactRoot.unmount())
})

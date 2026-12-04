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

import { createHash } from 'node:crypto'

export const name = 'psyche-settings-fixture'
export const inject = ['psycheEcosystem']
export function participant() {
  const choices = [{ value: 'one', label: '第一项' }, { value: 'two', label: '第二项' }]
  const fields = [
    { key: 'state', label: '只读状态', type: 'text', readOnly: true, maxLength: 40 },
    { key: 'title', label: '显示名', type: 'text', maxLength: 12, group: '显示', defaultValue: '本机示例' },
    { key: 'details', label: '显示细节', type: 'boolean', group: '显示', defaultValue: false, persistent: true },
    { key: 'size', label: '字号', type: 'slider', min: 10, max: 20, visibleWhen: { key: 'details', equals: true }, group: '显示' },
    { key: 'primary', label: '首选项', type: 'radio', options: choices, group: '显示' },
    { key: 'selected', label: '多选项', type: 'multi', options: choices, group: '显示' },
    { key: 'credential', label: '服务凭据', type: 'secret-ref', group: '资源' },
    { key: 'resource', label: '资源文件', type: 'file-ref', group: '资源' },
    { key: 'quiet', label: '静默时段', type: 'time-range', group: '时段', help: '可以跨午夜。' },
  ]
  const references = {
    credential: [{ value: 'ref-' + 'a'.repeat(32), label: '本机凭据' }],
    resource: [{ value: 'ref-' + 'b'.repeat(32), label: '本地词表',
      sha256: createHash('sha256').update('fixture dictionary').digest('hex') }],
  }
  const values = { credential: '', resource: '', state: '本机运行', title: '本机示例', details: false, size: 14, primary: 'one', selected: ['one'], quiet: '23:00-08:00' }
  return { values, fields, references, manifest: {
    $schema: 'https://example.invalid/dsh-plugin-0.15.schema.json', manifestVersion: '0.15',
    id: name, name: '动态设置示例', version: '1.0.0', facets: { host: { entry: 'index.js', apiVersion: 'v1alpha1' } },
    requires: { contracts: [{ apiVersion: 'state.psyche/v1alpha1', kind: 'State', optional: true }] },
    permissions: [{ name: 'capability.public', scope: 'public' }, { name: 'settings.write', scope: 'local-config' }],
    contributes: { 'x-psyche.capabilities': [{ apiVersion: 'settings.psyche/v1alpha1', kind: 'SettingsContribution',
      id: name + '.settings', name: 'settings', spec: { operations: ['read', 'write'], fields } }] },
  }, activate(context) {
    values.details = context.initialSettings?.details ?? false
    return { invoke(call) {
      if (call.operation === 'read') return { ...values, $references: references,
        $application: values.resource ? { resource: 'restart' } : {} }
      call.saveSetting?.()
      values[call.input.key] = call.input.value
      return null
    } }
  } }
}
export function apply(ctx) {
  ctx.effect(() => {
    const registration = ctx.psycheEcosystem.register(participant())
    return () => registration.dispose()
  }, 'psyche-settings-fixture')
}
export default { name, inject, apply }

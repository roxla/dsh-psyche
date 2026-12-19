import assert from 'node:assert/strict'

/** Supply the production bootstrap state before opening a normal workbench tab. */
export async function openRunningQqPanel(panel) {
  const index = panel.requests.findIndex(request => request.url === '/api/psyche/panel')
  assert.notEqual(index, -1, 'workbench requests its panel snapshot')
  const [request] = panel.requests.splice(index, 1)
  await panel.reply(request, {
    ok: true, enabled: true, prefs: { sea: false, promptSection: null }, settings: [], personaInit: null, notes: [],
    state: null, proposals: [], behavior: null, bootstrap: { ready: true, reason: null, protectedExisting: true },
  })
  panel.open('qq')
}

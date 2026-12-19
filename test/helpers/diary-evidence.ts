import type { Core, Db } from '../../packages/core/dist/index.js'

export async function attachDiaryEvidence(
  core: Core, db: Db, input: { text: string; at: string; eventId?: string; artifactId?: string },
): Promise<void> {
  const { sourceId } = await core.capture({
    platform: 'desktop', channel: 'desktop', origin: 'user',
    sessionRef: 'diary-fixture', text: input.text, at: input.at,
  })
  if (input.eventId) {
    db.run('INSERT INTO event_sources(event_id,source_id) VALUES (?,?)', [input.eventId, sourceId])
  }
  if (input.artifactId) {
    db.run(
      "INSERT INTO artifact_evidence(artifact_id,revision,source_id,relation,independence_key,created_at) VALUES (?,1,?,'supports',?,?)",
      [input.artifactId, sourceId, sourceId, input.at],
    )
  }
}

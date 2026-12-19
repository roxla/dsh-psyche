import {
  derivedArtifactVisible, derivedEventVisible, derivedSourceVisible, derivedTensionVisible,
  type DerivedAccess, type DerivedCondition,
} from './derived-access.js'

export const SCOPED_DIARY_ALGORITHM = 'diary-v1-scoped'

/** SQL aliases d/v denote the diary shell and the exact version being returned. */
export function diaryVisible(access: DerivedAccess): DerivedCondition {
  const contact = access.surface === 'group' ? null : access.contactId?.trim() || null
  const room = access.surface === 'group' ? access.roomId?.trim() || null : null
  const namespace = access.qqAccountId === undefined ? '' : `qq:${access.qqAccountId}:`
  const key = room ? `${namespace}room:${room}` : contact ? `${namespace}contact:${contact}` : null
  const refs = "CASE WHEN json_valid(v.source_refs) AND substr(ltrim(v.source_refs),1,1)='[' THEN v.source_refs ELSE '[]' END"
  const id = "json_extract(j.value,'$.refId')"
  const revision = "json_extract(j.value,'$.refRevision')"
  const artifact = derivedArtifactVisible(id, revision, access)
  const event = derivedEventVisible('diary_event', access)
  const tension = derivedTensionVisible('diary_tension', access)
  const source = derivedSourceVisible(id, access)
  return {
    sql: `d.persona_id='main' AND v.algorithm_version=?
      AND ((?=1 AND d.scope_key='global' AND d.contact_id IS NULL AND d.room_id IS NULL)
        OR (d.scope_key=? AND d.contact_id IS ? AND d.room_id IS ?))
      AND json_array_length(${refs}) > 0
      AND NOT EXISTS (SELECT 1 FROM json_each(${refs}) j WHERE NOT COALESCE((CASE
        WHEN j.type <> 'object' THEN 0
        WHEN json_type(j.value,'$.refId') IS NOT 'text' THEN 0
        WHEN json_extract(j.value,'$.refType')='artifact' THEN (${artifact.sql})
        WHEN json_extract(j.value,'$.refType')='event' THEN EXISTS (
          SELECT 1 FROM events diary_event WHERE diary_event.event_id=${id} AND (${event.sql}))
        WHEN json_extract(j.value,'$.refType')='tension' THEN EXISTS (
          SELECT 1 FROM tension_versions diary_tension WHERE diary_tension.tension_id=${id}
            AND diary_tension.version=${revision} AND (${tension.sql}))
        WHEN json_extract(j.value,'$.refType')='source' THEN (${source.sql})
        ELSE 0 END),0))
      AND CASE WHEN json_valid(v.tension_refs) AND substr(ltrim(v.tension_refs),1,1)='[' THEN NOT EXISTS (
        SELECT 1 FROM json_each(v.tension_refs) t WHERE t.type <> 'text' OR NOT EXISTS (
          SELECT 1 FROM json_each(${refs}) j WHERE CASE WHEN j.type='object' THEN
            json_extract(j.value,'$.refType')='tension' AND ${id}=t.value ELSE 0 END
        )) ELSE 0 END`,
    params: [SCOPED_DIARY_ALGORITHM, access.surface === 'personal' ? 1 : 0, key, contact, room,
      ...artifact.params, ...event.params, ...tension.params, ...source.params],
  }
}

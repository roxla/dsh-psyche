// Optional local integration. Install the standalone manager alongside this SDK.
import { fileURLToPath } from 'node:url'
import { defineParticipant } from 'dsh-psyche-sdk'
import { reviewBundle, snapshot } from 'roxla.dsh-skill-manager/bundle'

export const name = 'example.managed-glossary'
export const inject = ['psycheEcosystem']
export function participant(directory = fileURLToPath(new URL('./glossary/', import.meta.url))) {
  const {bundle, readSkillBundle} = reviewBundle(directory,'glossary','local-example','1.0.0')
  return defineParticipant({
    id:name, name:'专名校正示例', version:'1.0.0', entry:'managed-glossary.mjs',
    operations:{ skill:['run'] }, readSkillBundle,
    skill:{
      bundle, purpose:'依据当前批准的本机词表校正专名。',
      risk:'按字面替换全部匹配项。结果需要人工核对。',
      evidence:'本机示例目录的 SKILL.md 与 names.json，仅处理本次提交的文本。',
      sample:'Ling Ban',expected:'Psyche',
    },
    activate(){
      return {skill:{run({input,signal}){
        signal.throwIfAborted()
        if (typeof input !== 'string') throw Error('INVALID_INPUT')
        // Use the verified bytes directly, never import modules from a skill.
        const data = snapshot(directory,bundle.sha256).contents.get('names.json')
        if (!data || data.length > 1024) throw Error('INVALID_DICTIONARY')
        const {from,to} = JSON.parse(data.toString('utf8'))
        if (![from,to].every(s=>typeof s==='string' && s.trim() && s.length<=64)) throw Error('INVALID_DICTIONARY')
        return input.replaceAll(from,()=>to)
      }}}
    }
  })
}

export function apply(ctx) {
  ctx.effect(()=>{
    const registration = ctx.psycheEcosystem.register(participant())
    return ()=>registration.dispose()
  },name)
}
export default {name,inject,apply}

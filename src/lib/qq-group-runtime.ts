import {groupHash,groupRoomPolicies,groupSilenced,type Core,type RoomPolicy} from 'dsh-psyche-core'
import {GroupScheduler} from './group-scheduler.js'
import {GroupHostTurns} from './group-host-turn.js'
import {GroupInputBoundary,isGroupInputBoundary} from './group-input-boundary.js'
import {createGroupReplyConnection} from './group-qq-reply.js'
import type {QqSessionIdentity} from './qq-session-origin.js'
import {sameQqAccessProof,type QqBridge,type QqAccessProof} from './qq-bridge.js'
import type {GroupMemoryTurn} from './qq-memory-access.js'

export interface QqGroupRuntimeOptions {
  core:Core;host:any;bridge:QqBridge
  groups:unknown;provider:string;model:string;cwd?:string
  announce(snapshot:ReturnType<Core['readGroupBatch']>):void
  bound(sessionId:string,roomId:string):boolean
  forget(sessionId:string):void
  warn(code:string):void
  active?():boolean
  registerMemoryTurn?(read:(agent:object,sessionId:string,groupId:string)=>GroupMemoryTurn|null):void
  /** BL-04: register group session origin before creation; false => refuse to create.
   *  BL-07-C: the member's stable id is part of the registration (revocation re-check).
   *  BL-07-C/139: kind + group id must come from the creator (rooms.external_room_id). */
  rememberSession?:(sessionId:string,identity:QqSessionIdentity)=>boolean
  /**
   * UI-5（第 223 轮①）：本轮模型正文的注入映射，入参是已组装好的 `snapshot.projection`。
   * 缺省时群回复完全不带词条，行为与旧版一致。
   */
  modelText?:(text:string,snapshot:ReturnType<Core['readGroupBatch']>)=>string|null
}
export interface GroupRuntimeDeps {
  boundary:unknown
  agents:any
  sessions:any
  persistence:any
  /** 证明来自本 Provider/Model 的群输入边界（H-1），是「能不能回复」的第一道前提。 */
  proofOk:boolean
  /** 证明 + Agents + sessions.flush + sessionPersistence 全都具备才允许建群运行时。 */
  ready:boolean
}
/**
 * 群运行时的依赖读取（第 39 轮裁定 A 抽出来供生产装配验收用）：
 * 只读宿主服务，不创建 Agent、不调模型、不发消息；缺任何一项都返回 ready=false。
 */
export function readGroupRuntimeDeps(host:any,provider:string,model:string):GroupRuntimeDeps {
  const get=(name:string)=>typeof host?.get==='function'?host.get(name,true):host?.[name]
  const boundary=get('psycheGroupInputProof')
  const agents=get('agents'),sessions=get('sessions'),persistence=get('sessionPersistence')
  const proofOk=isGroupInputBoundary(boundary,provider,model)
  return {boundary,agents,sessions,persistence,proofOk,ready:proofOk&&!!agents&&!!sessions?.flush&&!!persistence}
}
export async function startQqGroupRuntime(options:QqGroupRuntimeOptions):Promise<GroupScheduler|null> {
  // Absent/foreign proof Producer means capture-only, before any Agent is created.
  const {core,host,bridge}=options
  const get=(name:string)=>typeof host.get==='function'?host.get(name,true):host[name]
  if(![...groupRoomPolicies(options.groups).values()].some(p=>p.reply.enabled))return null
  // P4-B 只由群策略的 `reply.enabled` 决定；H-1 能力到位也**不**能自己打开回复。
  const deps=readGroupRuntimeDeps(host,options.provider,options.model)
  if(!deps.ready){options.warn('GROUP_PROOF_UNAVAILABLE');return null}
  const {agents,sessions:sessionsApi,persistence}=deps
  // ready 已由 isGroupInputBoundary 保证；这里只是把类型收窄。
  const boundary=deps.boundary as GroupInputBoundary
  const connections=new Set<ReturnType<typeof createGroupReplyConnection>>()
  const sessions=new Set<string>()
  const policies=()=>groupRoomPolicies(options.groups)
  let scheduler:GroupScheduler
  const turns=new GroupHostTurns(core,{agents,on:host.on.bind(host),sessions:sessionsApi,persistence},boundary,{
    announce(snapshot){sessions.add(snapshot.batch.session_id);options.announce(snapshot)},
    bound:options.bound,cwd:options.cwd,warn:options.warn,rememberSession:options.rememberSession,
    ...(options.modelText===undefined?{}:{modelText:options.modelText}),
    recoveryPolicy(snapshot){
      const p=policies().get(JSON.parse(snapshot.batch.policy_json).externalRoomId)
      return p?.reply.enabled&&p.policyHash===snapshot.batch.policy_hash&&core.db.get('SELECT 1 FROM rooms WHERE room_id=? AND active=1',[snapshot.batch.room_id])?p:null
    },
    async send(snapshot,text,live) {
      const b=snapshot.batch,account=bridge.accessAccount(),endpoint=bridge.replyEndpoint()
      const policy=policies().get(JSON.parse(b.policy_json).externalRoomId)
      const active=()=>live()&&scheduler.active&&bridge.transportStatus()==='connected'&&bridge.accessAccount()===account&&!!account&&groupHash(account)===b.account_key&&
        bridge.configuredTransportId()===b.transport_id&&
        !!policy&&policies().get(policy.externalRoomId)?.policyHash===b.policy_hash&&!groupSilenced(policy,Date.now())&&!!core.db.get('SELECT 1 FROM rooms WHERE room_id=? AND active=1',[b.room_id])
      if(!account||!endpoint||!policy||!active()||text.length>8000)return {outcome:'cancelled',reason:'send_gate_or_oversize'}
      const connection=createGroupReplyConnection({...endpoint,account,groupId:policy.externalRoomId,active})
      connections.add(connection)
      try {
        if(!await connection.connect())return {outcome:'cancelled',reason:'connection_not_ready'}
        if(!active())return {outcome:'cancelled',reason:'stale_epoch'}
        await core.groupSchedule({kind:'begin-send',ownerId:scheduler.ownerId,epoch:scheduler.epoch,now:Date.now(),batchId:b.batch_id,policy})
        const result = await connection.send(text)
        return result.platformMessageId ? { ...result, platformMessageId: bridge.sourceMessageId(result.platformMessageId) } : result
      }finally{connections.delete(connection);await connection.close()}
    },
  })
  const memoryTurns = new Map<string, { groupId: string; proof: QqAccessProof }>()
  options.registerMemoryTurn?.((agent, sessionId, groupId) => {
    const turn = memoryTurns.get(sessionId)
    if (!turn || turn.groupId !== groupId || !turns.ownsMemoryTurn(agent, sessionId)) return null
    const current = bridge.accessProof({ kind: 'group', groupId })
    return sameQqAccessProof(current, turn.proof) ? { identity: turn, accountId: turn.proof.accountId } : null
  })
  scheduler=new GroupScheduler(core,{
    policies,account:()=>bridge.accessAccount()||null,transportId:()=>bridge.configuredTransportId(),connected:()=>bridge.transportStatus()==='connected',available:()=>options.active?.()!==false&&get('psycheGroupInputProof')===boundary,provider:options.provider,model:options.model,
    recover:context=>turns.recover(context),
    async run(snapshot,context) {
      if (options.registerMemoryTurn === undefined) return turns.run(snapshot, context)
      const { batch } = snapshot
      const groupId = JSON.parse(batch.policy_json).externalRoomId as string
      const proof = bridge.accessProof({ kind: 'group', groupId })
      if (proof === null || groupHash(proof.accountId) !== batch.account_key) return false
      const turn = { groupId, proof }
      memoryTurns.set(batch.session_id, turn)
      try {
        return await turns.run(snapshot, context)
      } finally {
        if (memoryTurns.get(batch.session_id) === turn) memoryTurns.delete(batch.session_id)
      }
    },warn:options.warn,
    async cancel(){
      await Promise.allSettled([...connections].map(c=>c.close()))
      const quiet=await turns.close()
      if(quiet)for(const id of sessions)options.forget(id)
      return quiet
    },
  })
  try{await scheduler.start();return scheduler}catch(error){await turns.close();throw error}
}

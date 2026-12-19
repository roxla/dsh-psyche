// D-2: actual Host message/turn/flush correlation. This does not implement an agent loop.
import {createGroupProofAuthority,groupProofData,groupCanonical,groupHash,type Core,type GroupProofData} from 'dsh-psyche-core'
import type {GroupInputBoundary} from './group-input-boundary.js'
import type {QqSessionIdentity} from './qq-session-origin.js'
import {messageText} from './qq-bridge.js'
type Snapshot=ReturnType<Core['readGroupBatch']>
interface Agent {
  id:string;status?:string;session:any;ctx?:any
  inbox:{hasPending:boolean;clear():void}
  followup(message:unknown):void
  cancel(cause:unknown,options?:unknown):void
  whenIdle():Promise<void>
}
interface Host {
  agents:{get(id:string):Agent|undefined;create(options:any):Promise<{agent:Agent;dispose():Promise<void>}>;resume(options:any):Promise<{agent:Agent;dispose():Promise<void>}>}
  on(name:string,listener:(...args:any[])=>any,options?:unknown):(()=>void)|undefined
  sessions:{flush(session:unknown):Promise<boolean>}
  persistence:{open(id:string,mode:'read'):Promise<any>|any}
}
interface Active {
  snapshot:Snapshot;context:{ownerId:string;epoch:number;isActive():boolean};agent:Agent
  /**
   * 本轮真正投给模型的用户正文：`snapshot.projection`，或在它前面拼好「本对象黑话」的版本。
   *
   * 第 223 轮①：群聊注入就落在 `group-host-turn` 组装本轮模型输入的位置——复用
   * `snapshot.projection` 的投影，不改 `snapshot` 本身，也不在桥接层另造一条路径。
   * 每个 turn 只算一次，之后 pre-step 校验与 followup 用的都是同一个字符串。
   */
  text:string
  turn:number|null;lastStep:number;finalMessage:{id:string;text:string;step:number}|null
  inputSeq:number|null
  offProof:(()=>void)|null;resolve:(value:boolean)=>void;timer:ReturnType<typeof setTimeout>;closing:boolean
}
const eventList=(value:any):any[]=>Array.isArray(value)?value:Array.isArray(value?.events)?value.events:Array.isArray(value?.items)?value.items:[]
/** 一条消息的 content 是否就是「整段纯文本」这唯一形态（注入只改这段文本）。 */
const sameModelInput=(content:unknown,text:string):boolean=>JSON.stringify(content)===JSON.stringify([{type:'text',text}])
interface GroupHostDeps {
  announce(snapshot:Snapshot):void
  bound(sessionId:string,roomId:string):boolean
  send(snapshot:Snapshot,text:string,active:()=>boolean):Promise<{outcome:'sent'|'failed'|'unknown'|'cancelled';platformMessageId?:string;reason?:string}>
  cwd?:string
  /**
   * BL-04 / BL-07-C：创建群模拟会话前登记来历（会话 id + **实际身份**）。
   * 返回 false 表示登记失败 → 拒绝创建。
   * 未提供时保持旧行为（仅用于不接 QQ 黑名单的场景与既有测试）。
   */
  rememberSession?:(sessionId:string,identity:QqSessionIdentity)=>boolean
  warn(code:string):void
  timeoutMs?:number
  now?:()=>number
  recoveryPolicy?(snapshot:Snapshot):unknown
  /**
   * UI-5（第 223 轮①）：把「本对象、本登录账号」的黑话拼进本轮模型输入。
   *
   * 入参是已经组装好的 `snapshot.projection`，返回拼好的正文；返回 null/空串表示这次
   * 不注入（词库缺失、撤权、预算为 0 都走这条）。不提供时整条链路等于没有注入。
   */
  modelText?(text:string,snapshot:Snapshot):string|null
}
/**
 * 本批群消息的**触发成员实际身份**。第 139 轮：身份只认数据库里的实际值——
 * 成员号取自 contacts，群号取自 rooms.external_room_id（不是会话 id 去掉前缀）。
 * 只认 room_batch_members 里 is_trigger=1 的那一条，顺序按 room_seq，与 announce
 * 是同一个口径，不允许两处各查一套。
 */
export function groupTriggerSenderIdentity(core: Core, batchId: string): QqSessionIdentity | null {
  const row = core.db.get<{ stable_user_id: string; external_room_id: string | null }>(
    `SELECT c.stable_user_id, r.external_room_id FROM room_batch_members m JOIN sources s ON s.source_id=m.source_id JOIN contacts c ON c.contact_id=s.sender_contact_id LEFT JOIN rooms r ON r.room_id=m.room_id WHERE m.batch_id=? AND m.is_trigger=1 ORDER BY m.room_seq LIMIT 1`,
    [batchId],
  )
  const userId = typeof row?.stable_user_id === 'string' ? row.stable_user_id : ''
  if (userId.length === 0) return null
  // 群号查不到就返回 null 群号：登记侧会拒绝，不拿会话名补。
  const groupId = typeof row?.external_room_id === 'string' && row.external_room_id.length > 0 ? row.external_room_id : null
  return { kind: 'group', userId, groupId }
}

/**
 * BL-04（GPT 第 129/8 轮）：群会话必须先登记来历再创建；登记失败直接拒绝创建，
 * 不接受「允许创建但登记不上」的降级——那等于留一个未登记的写入窗口。
 * 抽成纯函数只为可测：它必须是 agents.resume/create 之前的唯一前置。
 *
 * BL-07-C：成员稳定号也必须是登记的一部分。拿不到成员号时同样拒绝创建——
 * 没有成员号的登记行在撤权时无法复核，等于把「不可验证」写成「已登记」。
 */
export function ensureGroupSessionOrigin(
  sessionId: string,
  identity: QqSessionIdentity | null,
  remember?: (sessionId: string, identity: QqSessionIdentity) => boolean,
): void {
  if (!remember) return
  if (identity === null || identity.userId.length === 0) throw new Error('GROUP_SESSION_ORIGIN_UNREGISTERED')
  if (!remember(sessionId, identity)) throw new Error('GROUP_SESSION_ORIGIN_UNREGISTERED')
}

/**
 * BL-04：把「登记 → resume → create」这一段抽成可注入的函数，只为能证明
 * 「登记失败时 resume / create 的调用次数都是零」。它必须是唯一入口，
 * 不允许别处再直接调 agents.resume / agents.create 建群会话。
 */
export async function provisionGroupSession<T extends { dispose?: unknown }>(options: {
  sessionId: string
  identity?: QqSessionIdentity | null
  remember?: (sessionId: string, identity: QqSessionIdentity) => boolean
  resume: () => Promise<T>
  create: () => Promise<T>
}): Promise<T> {
  ensureGroupSessionOrigin(options.sessionId, options.identity ?? null, options.remember)
  try {
    return await options.resume()
  } catch {
    return await options.create()
  }
}

export class GroupHostTurns {
  readonly core:Core
  readonly host:Host
  readonly boundary:GroupInputBoundary
  readonly deps:GroupHostDeps
  readonly #active=new Map<string,Active>()
  readonly #owned=new Map<string,{agent:Agent;dispose():Promise<void>}>()
  readonly #creating=new Set<Promise<{agent:Agent;dispose():Promise<void>}|undefined>>()
  readonly #listeners:Array<()=>void>=[]
  readonly #authority=createGroupProofAuthority()
  readonly #guarded=new WeakSet<object>()
  readonly #toolDisposers:Array<()=>void>=[]
  #closed=false
  ownsMemoryTurn(agent: object, sessionId: string): boolean {
    const active = this.#active.get(sessionId)
    return active !== undefined && active.agent === agent && active.turn !== null && !active.closing && this.#live(active)
  }
  constructor(core:Core,host:Host,boundary:GroupInputBoundary,deps:GroupHostDeps) {
    this.core=core;this.host=host;this.boundary=boundary;this.deps=deps
    const pre=host.on('agent/pre-step',async(payload:any,next:()=>Promise<any>)=>{
      const id=payload.agent?.id
      if(typeof id!=='string'||!id.startsWith('qq-group-'))return next()
      const a=this.#active.get(id)
      if(this.#closed||!a||!a.context.isActive())return {kind:'reject'}
      const decision=await next()
      if(decision?.kind!=='enter')return decision
      const ordinary=(decision.messages??[]).filter((m:any)=>m?.source?.kind==='user')
      const own=ordinary.find((m:any)=>m.id===a.snapshot.batch.message_id)
      if(a.turn===null&&!own||ordinary.some((m:any)=>m.id!==a.snapshot.batch.message_id)||a.turn!==null&&a.turn!==payload.turn)return {kind:'reject'}
      if(own&&!sameModelInput(own.content,a.text))return {kind:'reject'}
      if(!this.deps.bound(id,a.snapshot.batch.room_id))return {kind:'reject'}
      a.turn=payload.turn;a.lastStep=payload.step
      await this.core.groupSchedule({kind:'bind-turn',ownerId:a.context.ownerId,epoch:a.context.epoch,now:this.#now(),batchId:a.snapshot.batch.batch_id,turn:payload.turn,step:payload.step})
      a.offProof?.()
      a.offProof=this.boundary.bind(a.snapshot,payload.turn,payload.step,()=>this.#live(a),async proof=>{
        if(!this.#live(a))throw new Error('GROUP_STALE_EPOCH')
        const data=groupProofData(proof)
        const anchored=a.inputSeq===null?proof:this.#authority.issue({...data,inputSeq:a.inputSeq})
        await this.core.groupSchedule({kind:'receipt',ownerId:a.context.ownerId,epoch:a.context.epoch,now:this.#now(),batchId:a.snapshot.batch.batch_id,proof:anchored})
      },a.text)
      return decision
    },{prepend:true})
    if(pre)this.#listeners.push(pre)
    const events=host.on('session/event',(session:any,event:any)=>{
      const a=this.#active.get(session?.id)
      if(!a||this.#closed||!a.context.isActive())return
      if(event.type==='user/message'&&event.data?.id===a.snapshot.batch.message_id&&Number.isSafeInteger(event.seq))a.inputSeq=event.seq
      if(event.type==='assistant/message'&&event.data?.turn===a.turn) {
        const text=messageText(event.data.message)
        if(text&&typeof event.data.message?.id==='string')a.finalMessage={id:event.data.message.id,text,step:event.data.step}
      }
      if(event.type==='turn/end'&&event.data?.turn===a.turn&&!a.closing) {
        a.closing=true
        void this.#end(a,event).catch(()=>{this.deps.warn('GROUP_TURN_SETTLEMENT_FAILED');void this.#abort(a)})
      }
    })
    if(events)this.#listeners.push(events)
  }
  async run(snapshot:Snapshot,context:Active['context']):Promise<boolean> {
    if(this.#closed||!context.isActive())return true
    const id=snapshot.batch.session_id
    this.deps.announce(snapshot)
    const owned=await this.#ensureOwned(snapshot,context.isActive)
    if(!owned)return this.#closed||!context.isActive()
    const agent=owned.agent
    if(!context.isActive()||this.#closed){await owned.dispose();this.#owned.delete(id);return true}
    // Clear a previous generation's activity and queued input before admitting a new batch.
    if(agent.status!=='idle') {
      agent.cancel({kind:'hook',reason:'group_generation_recovery'},{keepInbox:false})
      if(!await this.#idle(agent))return false
    }
    if(!agent.inbox||typeof agent.inbox.clear!=='function')throw new Error('GROUP_INBOX_GATE_UNAVAILABLE')
    agent.inbox.clear()
    if(agent.inbox.hasPending||!await this.host.sessions.flush(agent.session))throw new Error('GROUP_INBOX_NOT_DURABLE')
    if(!this.#guarded.has(agent)) {
      const tools=agent.ctx?.tools
      if(!tools||typeof tools.restrict!=='function'||typeof tools.guard!=='function')throw new Error('GROUP_TOOL_GATE_UNAVAILABLE')
      const allowed=['psyche_recall'].filter(name=>tools.schemas().some((s:any)=>s.name===name))
      // A read-only subset, plus a final monotonic execution guard for scoped/local tools.
      if(!allowed.length)throw new Error('GROUP_READ_TOOLS_UNAVAILABLE')
      this.#toolDisposers.push(tools.restrict({allow:allowed}))
      this.#toolDisposers.push(tools.guard((exec:any)=>exec.name!=='psyche_recall'||!this.#active.get(id)?.context.isActive()?'GROUP_TOOL_DENIED':undefined))
      const offPresentation=tools.presentAs?.('native');if(typeof offPresentation==='function')this.#toolDisposers.push(offPresentation)
      this.#guarded.add(agent)
    }
    for(let i=0;i<80&&!this.deps.bound(id,snapshot.batch.room_id);i++)await new Promise(resolve=>setTimeout(resolve,25))
    if(!context.isActive()||!this.deps.bound(id,snapshot.batch.room_id))throw new Error('GROUP_BINDING_UNAVAILABLE')
    const selected=agent
    // 第 223 轮①：注入点就在这里的「组装本轮模型输入」——正文只由 snapshot.projection 派生。
    const text=this.#modelInput(snapshot)
    return await new Promise<boolean>((resolve,reject)=>{
      const timer=setTimeout(()=>{const a=this.#active.get(id);if(a)void this.#abort(a)},this.deps.timeoutMs??120000)
      const a:Active={snapshot,context,agent:selected,text,turn:null,lastStep:0,finalMessage:null,inputSeq:null,offProof:null,resolve,timer,closing:false}
      this.#active.set(id,a)
      try{selected.followup(Object.freeze({id:snapshot.batch.message_id,role:'user',content:Object.freeze([Object.freeze({type:'text',text})]),source:Object.freeze({kind:'user'})}))}
      catch{void this.#abort(a)}
    })
  }
  /**
   * UI-5：本轮投给模型的用户正文。
   *
   * 注入失败按「不注入」处理并记一条警告——宁可这轮不带黑话，也不能让群回复因为
   * 词库读取失败整批卡住；`snapshot.projection` 本身一个字都不改。
   */
  #modelInput(snapshot:Snapshot):string {
    const text=snapshot.projection
    const mapper=this.deps.modelText
    if(mapper===undefined)return text
    // 证明边界若只认投影原文，就不注入：不能出现「模型看到的正文」与证明对不上的情况。
    if(this.boundary.acceptsModelText!==true) {
      this.deps.warn('GROUP_MODEL_TEXT_UNPROVEN')
      return text
    }
    try {
      const mapped=mapper(text,snapshot)
      return typeof mapped==='string'&&mapped!==''?mapped:text
    } catch {
      this.deps.warn('GROUP_MODEL_TEXT_FAILED')
      return text
    }
  }
  async #idle(agent:Agent):Promise<boolean> {
    let timer:ReturnType<typeof setTimeout>|undefined
    try{return await Promise.race([agent.whenIdle().then(()=>agent.status==='idle'),new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),5000)})])}catch{return false}finally{if(timer)clearTimeout(timer)}
  }
  async #ensureOwned(snapshot:Snapshot,live:()=>boolean):Promise<{agent:Agent;dispose():Promise<void>}|undefined> {
    const id=snapshot.batch.session_id,existing=this.#owned.get(id)
    if(existing)return existing
    if(this.host.agents.get(id))return undefined
    const pending=(async()=>{
      const owned=await provisionGroupSession({
        sessionId:id,
        identity:groupTriggerSenderIdentity(this.core,snapshot.batch.batch_id),
        remember:this.deps.rememberSession,
        resume:()=>this.host.agents.resume({resumeSessionId:id,agentOptions:{provider:snapshot.batch.provider,model:snapshot.batch.model}}),
        create:()=>this.host.agents.create({sessionId:id,agentOptions:{provider:snapshot.batch.provider,model:snapshot.batch.model},...(this.deps.cwd?{meta:{cwd:this.deps.cwd}}:{})}),
      })
      if(typeof owned.dispose!=='function')throw new Error('GROUP_AGENT_OWNER_UNAVAILABLE')
      if(this.#closed||!live()){await owned.dispose();return undefined}
      this.#owned.set(id,owned);return owned
    })()
    this.#creating.add(pending)
    try{return await pending}finally{this.#creating.delete(pending)}
  }
  async #history(sessionId:string,fromSeq?:number,throughSeq?:number):Promise<any[]> {
    const handle=await this.host.persistence.open(sessionId,'read')
    if(!handle||typeof handle.read!=='function')throw new Error('GROUP_PERSISTENCE_UNAVAILABLE')
    const events:any[]=[],start=Math.max(0,(fromSeq??1)-1)
    try {
      let offset=start
      while(true) {
        const page=eventList(await handle.read(offset,500));events.push(...page);offset+=page.length
        if(page.length<500||throughSeq!==undefined&&page.some(e=>Number(e.seq)>=throughSeq))break
        if(offset-start>1000000)throw new Error('GROUP_HISTORY_LIMIT')
      }
      return events
    }finally{await handle.close()}
  }
  /** Reconcile durable completed work only. No followup, reply intent or network send here. */
  async recover(context:{ownerId:string;epoch:number;isActive():boolean}):Promise<void> {
    const rows=this.core.db.all<{batch_id:string}>("SELECT batch_id FROM room_batches WHERE state='interrupted' AND reason='worker_restart' AND epoch<? ORDER BY created_ms",[context.epoch])
    for(const row of rows) {
      if(this.#closed||!context.isActive())return
      try {
        const snapshot=this.core.readGroupBatch(row.batch_id),b=snapshot.batch
        const policy=this.deps.recoveryPolicy?.(snapshot)
        if(!policy)continue
        const receipt=this.core.db.get<{receipt_json:string}>("SELECT receipt_json FROM room_input_receipts WHERE batch_id=? AND kind='finish' ORDER BY rowid DESC LIMIT 1",[b.batch_id])
        const last=receipt?JSON.parse(receipt.receipt_json) as GroupProofData:null
        if(!last||!last.full||last.finish!=='stop'||last.step!==b.last_step)continue
        this.deps.announce(snapshot)
        const owned=await this.#ensureOwned(snapshot,context.isActive)
        if(!owned)continue
        if(owned.agent.status!=='idle')owned.agent.cancel({kind:'hook',reason:'group_recovery_read'},{keepInbox:false})
        if(!await this.#idle(owned.agent)||this.#closed||!context.isActive())continue
        owned.agent.inbox.clear()
        if(owned.agent.inbox.hasPending||!await this.host.sessions.flush(owned.agent.session))continue
        const durable=await this.#history(b.session_id,last.inputSeq)
        const input=durable.find(e=>e.type==='user/message'&&e.data?.id===b.message_id)
        const end=durable.find(e=>e.type==='turn/end'&&e.data?.turn===b.host_turn&&e.data?.reason?.kind==='completed')
        const candidate=durable.filter(e=>e.type==='assistant/message'&&e.data?.turn===b.host_turn&&e.data?.step===last.step).at(-1)
        const assistant=messageText(candidate?.data?.message)?candidate:null
        // 第 223 轮①：注入后正文可能已不是投影原文。历史里两种形态都只由 projection 派生：
        // 投影原文（注入关着）或当时拼好的正文（预算变了重算可能不同），都接受。
        const expected=[snapshot.projection,this.#modelInput(snapshot)]
        if(!input||!end||!expected.some(text=>sameModelInput(input.data.content,text)))continue
        const reply=messageText(assistant?.data?.message)
        const data:GroupProofData={...last,kind:'turn',finish:'completed',endSeq:end.seq,flush:true,persistenceHash:groupHash(groupCanonical(JSON.parse(JSON.stringify({input,end,assistant})))),...(reply?{assistantMessageId:assistant.data.message.id,replyHash:groupHash(reply.trim())}:{})}
        if(this.#closed||!context.isActive())return
        await this.core.groupSchedule({kind:'reconcile',ownerId:context.ownerId,epoch:context.epoch,now:this.#now(),batchId:b.batch_id,policy:policy as any,proof:this.#authority.issue(data)})
      }catch{this.deps.warn('GROUP_RECOVERY_UNPROVED')}
    }
  }
  #done(a:Active,quiet:boolean) {
    clearTimeout(a.timer);a.offProof?.();this.boundary.forget(a.snapshot.batch.batch_id)
    if(quiet&&this.#active.get(a.snapshot.batch.session_id)===a)this.#active.delete(a.snapshot.batch.session_id)
    a.resolve(quiet)
  }
  async #abort(a:Active):Promise<void> {
    if(this.#active.get(a.snapshot.batch.session_id)!==a)return
    try{a.agent.cancel({kind:'hook',reason:'group_turn_incomplete'},{keepInbox:false})}catch{this.#done(a,false);return}
    this.#done(a,await this.#idle(a.agent))
  }
  async #end(a:Active,event:any) {
    if(!this.#live(a))return
    if(event.data.reason?.kind!=='completed'){await this.#abort(a);return}
    const last=this.boundary.last(a.snapshot.batch.batch_id)
    if(!last||last.finish!=='stop'||a.finalMessage&&a.finalMessage.step!==last.step){await this.#abort(a);return}
    if(!await this.host.sessions.flush(a.agent.session))throw new Error('GROUP_PERSISTENCE_UNAVAILABLE')
    const durable=await this.#history(a.snapshot.batch.session_id,a.inputSeq??undefined,event.seq)
    const input=durable.find(e=>e.type==='user/message'&&e.data?.id===a.snapshot.batch.message_id)
    const end=durable.find(e=>e.type==='turn/end'&&e.seq===event.seq&&e.data?.turn===a.turn&&e.data?.reason?.kind==='completed')
    const assistant=a.finalMessage?durable.find(e=>e.type==='assistant/message'&&e.data?.turn===a.turn&&e.data?.step===last.step&&e.data?.message?.id===a.finalMessage!.id):null
    if(!input||!end||a.finalMessage&&(!assistant||messageText(assistant.data.message)!==a.finalMessage.text))throw new Error('GROUP_DURABLE_TURN_MISSING')
    if(!this.#live(a)){return}
    const proof=this.#authority.issue({...last,kind:'turn',finish:'completed',endSeq:end.seq,flush:true,persistenceHash:groupHash(groupCanonical(JSON.parse(JSON.stringify({input,end,assistant})))),...(a.inputSeq===null?{}:{inputSeq:a.inputSeq}),...(a.finalMessage?{assistantMessageId:a.finalMessage.id,replyHash:groupHash(a.finalMessage.text.trim())}:{})})
    await this.core.groupSchedule({kind:'complete',ownerId:a.context.ownerId,epoch:a.context.epoch,now:this.#now(),batchId:a.snapshot.batch.batch_id,proof})
    if(!a.finalMessage){this.#done(a,await this.#idle(a.agent));return}
    await this.core.groupSchedule({kind:'prepare-reply',ownerId:a.context.ownerId,epoch:a.context.epoch,now:this.#now(),batchId:a.snapshot.batch.batch_id,text:a.finalMessage.text,hostMessageId:a.finalMessage.id})
    if(!this.#live(a))return
    const outcome=await this.deps.send(a.snapshot,a.finalMessage.text,()=>this.#live(a))
    if(this.#live(a))await this.core.groupSchedule({kind:'settle-send',ownerId:a.context.ownerId,epoch:a.context.epoch,now:this.#now(),batchId:a.snapshot.batch.batch_id,...outcome})
    this.#done(a,await this.#idle(a.agent))
  }
  async close():Promise<boolean> {
    this.#closed=true
    for(const off of this.#listeners.splice(0))off()
    await Promise.allSettled([...this.#creating])
    const active=[...this.#active.values()]
    for(const a of active)try{a.agent.cancel({kind:'hook',reason:'group_plugin_unload'},{keepInbox:false})}catch{this.deps.warn('GROUP_CANCEL_FAILED')}
    const quiet=await Promise.all(active.map(async a=>{const ok=await this.#idle(a.agent);this.#done(a,ok);return ok}))
    const ok=quiet.every(Boolean)
    if(ok) {
      for(const off of this.#toolDisposers.splice(0))try{off()}catch{ /* scope may already have unwound */ }
      await Promise.all([...this.#owned.values()].map(async owned=>{try{await owned.dispose()}catch(error){if(this.host.agents.get(owned.agent.id)===owned.agent)throw error}}))
      this.#owned.clear()
    }
    return ok
  }
  #live(a:Active):boolean {return !this.#closed&&a.context.isActive()&&this.#active.get(a.snapshot.batch.session_id)===a}
  #now():number {return this.deps.now?.()??Date.now()}
}

// Production seam for the final Adapter call boundary (H-1 contract). No Host implementation
// is assumed: without `registerCallBoundary` this module fails closed and keeps collection-only.
import {GroupInputBoundary} from './group-input-boundary.js'

export const PRODUCTION_PROOF_CODES={
  configMissing:'GROUP_PROOF_CONFIG_MISSING',
  hostCapabilityMissing:'GROUP_PROOF_HOST_CAPABILITY_MISSING',
  registerFailed:'GROUP_PROOF_REGISTER_FAILED'
} as const
export type ProductionProofUnavailableCode=(typeof PRODUCTION_PROOF_CODES)[keyof typeof PRODUCTION_PROOF_CODES]

/** Structural mirror of the frozen H-1 `LlmCallBoundary`; intentionally not imported from dsh-llm. */
export interface LlmCallBoundary {
  readonly id: string
  stream(options:unknown,next:()=>AsyncIterable<unknown>):AsyncIterable<unknown>
}
/** Structural mirror of the H-1 `registerCallBoundary` capability. */
export interface LlmCallBoundaryHost {
  registerCallBoundary(providers:string[],boundary:LlmCallBoundary):unknown
}
export interface ProductionProofOptions {
  llm:unknown
  provider?:string
  model?:string
  onUnavailable?:(code:ProductionProofUnavailableCode)=>void
}
export interface ProductionGroupInputProof {
  boundary:GroupInputBoundary|null
  dispose:()=>void
}
export interface InstallProductionProofOptions extends ProductionProofOptions {
  /**
   * 把证明登记成宿主服务（生产装配里就是 `ctx.provide`）。
   * 没有能力时不登记：群运行时读到 `undefined` 就停在采集只读，不会拿到半截对象。
   */
  provide:(name:string,value:unknown)=>unknown
}
/**
 * 生产装配（第 39 轮裁定 A）：创建 H-1 证明并作为 `psycheGroupInputProof` 暴露给群运行时。
 *
 * 设计取舍记在 `docs/audit/c2-2d-group-input-proof-wiring.md`：
 * - 没有 H-1 能力时**不**空登记，`onUnavailable` 只能被调用一次，日志里因此只有一条明确原因；
 * - 登记成功后返回的 disposer 负责「先停发证明，再注销服务与宿主注册」，卸载顺序不能反。
 */
export function installProductionGroupInputProof(options:InstallProductionProofOptions):ProductionGroupInputProof {
  const proof=createProductionGroupInputProof(options)
  if(proof.boundary===null)return proof
  let unprovide:(()=>void)|null=null
  try {
    const registered=options.provide('psycheGroupInputProof',proof.boundary)
    // cordis 的 provide 返回 Disposable：可能是函数，也可能是 { dispose() }，都兜住。
    if(typeof registered==='function')unprovide=registered as ()=>void
    else if(registered!==null&&typeof registered==='object'&&typeof (registered as {dispose?:unknown}).dispose==='function') {
      unprovide=()=>(registered as {dispose:()=>void}).dispose()
    }
  } catch {
    proof.dispose()
    options.onUnavailable?.(PRODUCTION_PROOF_CODES.registerFailed)
    return {boundary:null,dispose:noop}
  }
  if(unprovide===null) {
    // 登记了却拿不到注销手段：继续留着会在卸载后仍被查到，按注册失败处理。
    proof.dispose()
    options.onUnavailable?.(PRODUCTION_PROOF_CODES.registerFailed)
    return {boundary:null,dispose:noop}
  }
  const detach=unprovide
  let disposed=false
  return {
    boundary:proof.boundary,
    dispose:()=>{
      if(disposed)return
      disposed=true
      proof.dispose()
      try {detach()} catch {}
    }
  }
}
const noop=()=>{}
/** Capability detection is structural and fail-closed. Never falls back to hooks or Adapter replacement. */
export function detectCallBoundaryHost(llm:unknown):LlmCallBoundaryHost|null {
  if(!llm||typeof llm!=='object')return null
  try {
    const candidate=llm as {registerCallBoundary?:unknown}
    return typeof candidate.registerCallBoundary==='function'?llm as LlmCallBoundaryHost:null
  } catch {return null}
}
export function createProductionGroupInputProof(options:ProductionProofOptions):ProductionGroupInputProof {
  const unavailable=options.onUnavailable??noop
  const provider=typeof options.provider==='string'?options.provider.trim():''
  const model=typeof options.model==='string'?options.model.trim():''
  if(!provider||!model) {
    unavailable(PRODUCTION_PROOF_CODES.configMissing)
    return {boundary:null,dispose:noop}
  }
  const host=detectCallBoundaryHost(options.llm)
  if(!host) {
    unavailable(PRODUCTION_PROOF_CODES.hostCapabilityMissing)
    return {boundary:null,dispose:noop}
  }
  const boundary=new GroupInputBoundary(provider,model)
  const adapter:LlmCallBoundary={
    id:'psyche-group-input-proof',
    stream:(input,next)=>boundary.wrapFinal(input as Parameters<GroupInputBoundary['wrapFinal']>[0],next as ()=>AsyncIterable<never>)
  }
  let registered:unknown
  try {registered=host.registerCallBoundary([provider],adapter)} catch {
    boundary.close()
    unavailable(PRODUCTION_PROOF_CODES.registerFailed)
    return {boundary:null,dispose:noop}
  }
  if(typeof registered!=='function') {
    // The H-1 contract promises an idempotent disposer; anything else cannot be safely unloaded.
    boundary.close()
    unavailable(PRODUCTION_PROOF_CODES.registerFailed)
    return {boundary:null,dispose:noop}
  }
  const unregister=registered as ()=>void
  let disposed=false
  return {
    boundary,
    dispose:()=>{
      if(disposed)return
      disposed=true
      // Stop new proofs first, then detach the Host registration.
      boundary.close()
      try {unregister()} catch {}
    }
  }
}

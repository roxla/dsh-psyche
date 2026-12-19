import { createPublicKey, randomUUID, verify } from 'node:crypto'

type Agent = {session:object}
type Peer = { principal:{kind:string}, signal:AbortSignal }
type Route = {
  kind:'exact', auth:'required', path:string,
  resource(request:Request, peer?:Peer):Response|Promise<Response>
}
export type ReviewHost = {
  webServer:{register(route:Route):()=>void}
  agents:{get(id:string):Agent|undefined}
  sessions:{get(id:string):object|undefined}
  effect(fn:()=>()=>void):void
}

// Only the latest, explicitly shared projection may be read. Bind the signature
// to its exact content, the invocation and a bounded expiry, never to a directory.
export function reviewView<T>(reviewer:string|undefined, project:(agent:Agent, id:string)=>T|undefined,
  scope?:(agent:Agent)=>AbortSignal) {
  type Challenge = {session:object, id:string, until:number, nonce:string, message:string, signal?:AbortSignal}
  const pending = new WeakMap<Agent,Challenge>()
  const grants = new WeakMap<Agent,Challenge & {stop:AbortController}>()
  function clear(agent:Agent) {
    const grant = grants.get(agent)
    grants.delete(agent)
    pending.delete(agent)
    grant?.stop.abort()
  }
  function checkSession(agent:Agent) {
    const signal = scope?.(agent)
    const current = grants.get(agent) ?? pending.get(agent)
    if (current && (current.session !== agent.session || current.signal !== signal || signal?.aborted)) clear(agent)
    return signal
  }
  function describe(agent:Agent,id:string,until:number,nonce:string) {
    const now = Date.now()
    if (!reviewer || !Number.isSafeInteger(until) || until <= now || until > now + 600_000) {
      throw Error('skill-review:unavailable')
    }
    const view = project(agent,id)
    if (!view) throw Error('skill-review:unavailable')
    return {view, message:JSON.stringify(['dsh-skill-owner-view/2',id,until,view,nonce])}
  }
  function challenge(agent:Agent,id:string,until:number) {
    const signal = checkSession(agent)
    const prior = pending.get(agent)
    const nonce = prior?.id === id && prior.until === until ? prior.nonce : randomUUID()
    const {message} = describe(agent,id,until,nonce)
    pending.set(agent,{session:agent.session,id,until,nonce,message,signal})
    return message
  }
  function verifyReviewer(message:string,signature:string) {
    if (!reviewer) throw Error('skill-review:unavailable')
    const key = createPublicKey({key:Buffer.from(reviewer,'base64url'),format:'der',type:'spki'})
    if (key.asymmetricKeyType !== 'ed25519' || typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature) ||
        !verify(null,Buffer.from(message),key,Buffer.from(signature,'base64url'))) throw Error('skill-review:unavailable')
  }
  function publish(agent:Agent,id:string,until:number,signature:string) {
    checkSession(agent)
    const next = pending.get(agent)
    if (!next || next.id !== id || next.until !== until ||
        describe(agent,id,until,next.nonce).message !== next.message) throw Error('skill-review:unavailable')
    verifyReviewer(next.message,signature)
    const previous = grants.get(agent)
    pending.delete(agent)
    grants.set(agent,{...next,stop:new AbortController()})
    previous?.stop.abort()
  }
  function withdrawal(agent:Agent) {
    if (!read(agent)) throw Error('skill-review:unavailable')
    const grant = grants.get(agent)!
    return JSON.stringify(['dsh-skill-owner-view-withdraw/1',grant.message])
  }
  function withdraw(agent:Agent, signature:string) {
    verifyReviewer(withdrawal(agent),signature)
    clear(agent)
  }
  function read(agent:Agent) {
    checkSession(agent)
    const grant = grants.get(agent)
    if (!grant) return null
    try {
      const {view,message} = describe(agent,grant.id,grant.until,grant.nonce)
      const remainingMs = grant.until-Date.now()
      if (remainingMs > 0 && message === grant.message) return {view, remainingMs}
    } catch { /* Expired, revoked or no longer available. */ }
    clear(agent)
    return null
  }
  function watch(agent:Agent):AbortSignal|undefined {
    checkSession(agent)
    const grant = grants.get(agent)
    if (grant?.signal) return AbortSignal.any([grant.signal,grant.stop.signal])
    return grant?.stop.signal
  }
  return {clear,watch,withdrawal,withdraw,challenge,publish,read}
}

const headers = {'Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin'}

function ownerSession(request:Request,peer?:Peer) {
  const id = request.headers.get('X-DSH-Skill-Session')
  if (request.method === 'GET' && peer?.principal?.kind === 'owner' && peer.signal && !peer.signal.aborted &&
      !request.signal.aborted && request.headers.get('Sec-Fetch-Site') === 'same-origin' && id && id.length <= 256) {
    return id
  }
}

export function registerVersions(host:ReviewHost, inspect:(agent:Agent, request:Request, signal:AbortSignal)=>Promise<unknown>) {
  const lifetime = new AbortController()
  host.effect(()=>()=>lifetime.abort())
  host.effect(()=>host.webServer.register({
    kind:'exact',auth:'required',path:'/api/roxla-skill-manager/versions',
    async resource(request,peer) {
      const id = ownerSession(request,peer)
      const denied = () => new Response(null,{status:403,headers})
      if (!id || !peer || lifetime.signal.aborted) return denied()
      const signal = AbortSignal.any([lifetime.signal, request.signal, peer.signal])
      try {
        const agent = host.agents.get(id)
        const session = agent?.session
        if (!agent || !session || host.sessions.get(id) !== session) return denied()
        const result = await inspect(agent,request,signal)
        if (!ownerSession(request,peer) || lifetime.signal.aborted || host.agents.get(id) !== agent ||
            agent.session !== session || host.sessions.get(id) !== session) return denied()
        return Response.json(result,{headers})
      } catch { return signal.aborted ? denied() : new Response(null,{status:503,headers}) }
    }
  }))
}

export function registerReview(host:ReviewHost, read:(agent:Agent)=>{remainingMs:number}|null,
  watch?:(agent:Agent)=>AbortSignal|undefined) {
  let streams = 0
  const lifetime = new AbortController()
  host.effect(()=>()=>lifetime.abort())
  host.effect(()=>host.webServer.register({
    kind:'exact',auth:'required',path:'/api/roxla-skill-manager/review',
    resource(request,peer) {
      const id = ownerSession(request,peer)
      if (!id || !peer || lifetime.signal.aborted) {
        return new Response(null,{status:403,headers})
      }
      const agent = host.agents.get(id)
      const session = agent?.session
      const live = agent && session && session === host.sessions.get(id)
      const result = live ? read(agent) : null
      if (!live || !result || request.headers.get('Accept') !== 'application/x-ndjson') {
        return Response.json(result,{headers})
      }
      const grant = watch?.(agent)
      if (!grant || streams >= 8) return new Response(null,{status:503,headers})
      const stop = AbortSignal.any([grant,lifetime.signal,request.signal,peer.signal,AbortSignal.timeout(Math.min(result.remainingMs,30_000))])
      if (stop.aborted) return new Response(null,{status:403,headers})
      const sameSession = () => agent.session === session && host.agents.get(id) === agent && host.sessions.get(id) === session
      let release:()=>void
      let finish:()=>void
      let sent = false
      let released = false
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streams++
          finish = () => {
            if (released) return
            release()
            controller.close()
          }
          const checkSession = setInterval(() => {
            try { if (!sameSession() || !read(agent)) finish() } catch { finish() }
          },1000)
          release = () => {
            if (released) return
            released = true
            clearInterval(checkSession)
            stop.removeEventListener('abort',finish)
            streams--
          }
          stop.addEventListener('abort',finish,{once:true})
        },
        pull(controller) {
          if (sent || released) return
          try {
            const current = sameSession() ? read(agent) : null
            if (!current || stop.aborted) return finish()
            sent = true
            controller.enqueue(new TextEncoder().encode(JSON.stringify(current)+'\n'))
          } catch { finish() }
        },
        cancel() { release() },
      },{highWaterMark:0})
      return new Response(body,{headers:{...headers,'Content-Type':'application/x-ndjson'}})
    },
  }))
}

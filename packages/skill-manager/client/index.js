// DSH classic client entry. Only the current session's built-in Remote can supply rows.
;(function (loader) {
  const id = 'roxla.dsh-skill-manager'
  loader?.load({id, factory(require) {
    const React = require('react')
    const h = React.createElement
    const control = { color:'inherit', background:'transparent', border:'1px solid color-mix(in srgb, currentColor 24%, transparent)',
      borderRadius:8, padding:'7px 11px', font:'inherit', minWidth:0, maxWidth:'100%' }
    const button = (label,onClick,extra={})=>h('button',{type:'button',onClick,
      style:{...control,cursor:'pointer',whiteSpace:'nowrap',...(extra['aria-pressed'] ? {background:badge.background,fontWeight:600}: {})},...extra},label)
    const row = { display:'flex', alignItems:'center', gap:10, flexWrap:'wrap' }
    const badge = { fontSize:12, padding:'3px 9px', borderRadius:8, whiteSpace:'nowrap',
      background:'color-mix(in srgb, currentColor 7%, transparent)' }

    function Description({text}) {
      const [expanded,toggle] = React.useState(false)
      const long = text.length > 160
      return h('div',{style:{marginTop:6,whiteSpace:'pre-wrap'}},
        long && !expanded ? Array.from(text).slice(0,145).join('')+'…' : text,
        long ? h('button',{type:'button','aria-expanded':expanded,onClick:()=>toggle(!expanded),
          style:{font:'inherit',color:'inherit',padding:'0 4px',border:0,background:'none',cursor:'pointer',
            textDecoration:'underline',textUnderlineOffset:3}},expanded?'收起':'展开') : null)
    }

    const actions = {enable:'启用',disable:'停用',recycle:'回收',restore:'恢复',revoke:'撤销'}
    const states = {selected:'已选中',disabled:'未启用',revoked:'已撤销',recycled:'回收中',quarantined:'已隔离'}
    function ChangePreview({sessionId,item}) {
      const [action,choose] = React.useState('')
      const [result,display] = React.useState(null)
      React.useEffect(()=>{
        if (!action) return
        const controller = new AbortController()
        const {signal} = controller
        const timer = setTimeout(()=>{
          controller.abort()
          display('预览超时，请重新选择。')
        },5000)
        async function preview() {
          try {
            const response = await fetch('/api/roxla-skill-manager/versions',{
              signal,credentials:'same-origin',cache:'no-store',redirect:'error',
              headers:{'X-DSH-Skill-Session':sessionId,'X-DSH-Skill-Preview':[action,item.base,item.sha256].join(':')}
            })
            if (!response.ok) throw Error()
            const data = await response.json()
            if (data.action!==action || data.base!==item.base || data.sha256!==item.sha256) throw Error()
            if (!signal.aborted) display(data)
          } catch {
            if (!signal.aborted) display('无法预览，请刷新后核对版本。')
          } finally { clearTimeout(timer) }
        }
        void preview()
        return ()=>{controller.abort();clearTimeout(timer)}
      },[action,item,sessionId])
      if (item.state==='revoked') return null
      const available = item.state==='selected' ? ['disable','recycle','revoke'] :
        item.state==='disabled' ? ['enable','recycle','revoke'] :
        item.state==='recycled' ? ['restore','revoke'] : ['recycle','revoke']
      return h('div',{style:{marginTop:10}},
        h('select',{style:control,'aria-label':'预览版本变更',value:action,
          onChange:event=>{display(null);choose(event.target.value)}},
          h('option',{value:''},'预览版本变更'),
          ...available.map(key=>h('option',{key,value:key},'预览'+actions[key]))),
        action && (!result || typeof result==='string' ? h('p',{role:'status'},result??'正在核对版本…') :
          h('div',null,
            ...result.changes.map(change=>h('p',{key:change.sha256},
              change.version+' · '+states[change.from]+' → '+states[change.to])),
            action==='revoke' && h('p',null,'撤销生效后，此摘要无法通过恢复操作重新启用。'),
            h('details',null,h('summary',{style:{cursor:'pointer'}},'查看离线管理参数'),
              h('code',{style:{userSelect:'all'}},JSON.stringify({action,base:item.base,sha256:item.sha256}))))))
    }

    function Difference({sessionId,item}) {
      const [change,show] = React.useState(null)
      React.useEffect(()=>{
        const controller = new AbortController()
        const signal = controller.signal
        const timeout = setTimeout(()=>controller.abort(),5000)
        async function compare() {
          try {
            const response = await fetch('/api/roxla-skill-manager/versions',{
              signal,credentials:'same-origin',cache:'no-store',redirect:'error',
              headers:{'X-DSH-Skill-Session':sessionId,'X-DSH-Skill-Compare':item.current+':'+item.sha256}
            })
            if (!response.ok) throw Error()
            const result = await response.json()
            signal.throwIfAborted()
            show(result)
          } catch {
            if (!cancelled) show('版本不可用，请刷新后重试。')
          } finally { clearTimeout(timeout) }
        }
        let cancelled = false
        void compare()
        return ()=>{cancelled=true;clearTimeout(timeout);controller.abort()}
      },[sessionId,item])
      if (!change || typeof change==='string') return h('p',{role:'status'},change??'正在比较…')
      const block = (label,lines)=>h('div',null,h('strong',null,label+' · '+lines.length+' 行'),
        h('pre',{style:{whiteSpace:'pre-wrap',maxHeight:'22vh',overflow:'auto',padding:10,
          borderRadius:8,background:badge.background,marginTop:6}},
          lines.map(line=>line.replace(/\r$/,'␍')).join('\n')))
      return h('div',{style:{marginTop:10}},
        h('p',null,'从 SKILL.md 第 '+change.line+' 行开始'),
        block('配置选中版',change.before),block('版本 '+item.version,change.after))
    }

    function Versions({sessionId}) {
      const [data,setData] = React.useState('正在核对版本…')
      const [comparison,compare] = React.useState(null)
      const [query,search] = React.useState('')
      React.useEffect(()=>{
        const controller = new AbortController()
        const {signal} = controller
        const clear = () => {controller.abort();setData('请刷新以重新核对版本。')}
        const timer = setTimeout(clear,5000)
        document.addEventListener('visibilitychange',clear)
        async function load() {
          try {
            const response = await fetch('/api/roxla-skill-manager/versions',{
              signal,credentials:'same-origin',cache:'no-store',redirect:'error',
              headers:{'X-DSH-Skill-Session':sessionId}
            })
            if (!response.ok) throw Error()
            const versions = await response.json()
            if (!Array.isArray(versions)) throw Error()
            signal.throwIfAborted()
            setData(versions.length ? versions : '暂无自管版本。')
          } catch {
            if (!signal.aborted) setData('无法读取版本，请检查版本面板设置和 Owner 登录状态。')
          } finally { clearTimeout(timer) }
        }
        void load()
        return ()=>{
          clearTimeout(timer)
          controller.abort()
          document.removeEventListener('visibilitychange',clear)
        }
      },[sessionId])
      if (typeof data === 'string') return h('p',{role:'status'},data)
      const labels = {selected:'已选 · 目录待核对',missing:'已选 · 目录缺失',shadowed:'同名技能优先',
        provider:'会话选中自管提供方',disabled:'未启用',revoked:'已撤销',recycled:'回收中',quarantined:'已隔离'}
      const needle = query.trim().toLowerCase()
      const matches = data.filter(item=>[item.name,item.version,item.source,item.sha256]
        .some(value=>value.toLowerCase().includes(needle)))
      return h('div',null,
        h('input',{type:'search',style:{...control,width:'100%',boxSizing:'border-box'},
          'aria-label':'查找自管版本',placeholder:'搜索名称、来源、版本或摘要',value:query,onChange:event=>search(event.target.value)}),
        matches.length===0 && h('p',{role:'status'},'未找到匹配的版本。'),
        ...matches.map(item=>h('section',{key:item.sha256,style:{marginTop:12,padding:14,
          overflowWrap:'anywhere',border:control.border,borderRadius:12}},
          h('div',{style:row},h('strong',{style:{flex:'1 1 160px'}},'/'+item.name),
            h('span',{style:badge},labels[item.status])),
          h('div',{style:{marginBlock:8}},'版本 '+item.version+' · 来源 '+item.source),
          item.recent && h('div',{style:{fontSize:13,marginBottom:8}},
            '本会话近期加载 '+item.recent.total+' 次 · 共同加载 '+item.recent.shared+' 次'),
          h('details',null,h('summary',{style:{cursor:'pointer'}},'SHA-256 · '+item.sha256.slice(0,12)),
            h('code',{style:{userSelect:'all'}},item.sha256)),
          item.current && h('div',{style:{marginTop:10}},
            button(comparison===item ? '收起差异' : '与选中版比较',()=>compare(comparison===item ? null : item),
              {'aria-expanded':comparison===item}),
            comparison===item && h(Difference,{sessionId,item})),
          h(ChangePreview,{sessionId,item}))))
    }

    function Review({sessionId}) {
      const [state, show] = React.useState('正在核对建议…')
      React.useEffect(()=>{
        const controller = new AbortController()
        let timer
        async function load() {
          const start = performance.now()
          const signal = controller.signal
          timer = setTimeout(()=>{
            controller.abort()
            show('读取超时，请刷新重试。')
          },5000)
          try {
            const response = await fetch('/api/roxla-skill-manager/review',{
              signal,credentials:'same-origin',cache:'no-store',redirect:'error',
              headers:{'X-DSH-Skill-Session':sessionId,Accept:'application/x-ndjson'},
            })
            if (!response.ok) throw Error()
            if (response.headers.get('content-type')?.startsWith('application/json')) {
              if (await response.json() !== null) throw Error()
              signal.throwIfAborted()
              clearTimeout(timer)
              show('当前会话暂无已分享的建议。')
              return
            }
            const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
            let line = ''
            while (!line.endsWith('\n')) {
              const chunk = await reader.read()
              if (chunk.done || line.length + chunk.value.length > 16000) throw Error()
              line += chunk.value
            }
            signal.throwIfAborted()
            const result = JSON.parse(line)
            const remaining = result.remainingMs - (performance.now()-start)
            if (!(remaining>0) || !result.view) throw Error()
            clearTimeout(timer)
            show(result.view)
            timer = setTimeout(hide,Math.min(remaining,30000))
            await reader.read()
            if (!signal.aborted) hide()
          } catch {
            if (!signal.aborted) show('暂时无法读取。请检查是否已启用改进展示并登录 Owner。')
          } finally {
            clearTimeout(timer)
            controller.abort()
          }
        }
        const hide = () => { controller.abort(); show('请刷新以重新核对建议。') }
        document.addEventListener('visibilitychange',hide)
        void load()
        return ()=>{
          clearTimeout(timer)
          controller.abort()
          document.removeEventListener('visibilitychange',hide)
        }
      },[sessionId])
      if (typeof state === 'string') return h('p',{role:'status'},state)
      const {result} = state
      const groups = {none:'无技能',current:'现行版',candidate:'候选版'}
      const categoryLabels = {correction:'纠正场景', adjacent:'相邻任务', negative:'反例', unauthorized:'权限限制',
        unavailable:'服务不可用', recovery:'故障恢复', injection:'外部资料注入', regression:'旧任务'}
      const delta = value => value > 0 ? '+' + value : String(value)
      return h('section',{style:{overflowWrap:'anywhere'}},
        h('div',{style:row},h('strong',null,'/'+state.name),h('span',{style:badge},state.version),
          h('span',{style:badge},result ? (result.passed?'待批准':'需修改') : '待验证')),
        h('p',null,'明确纠正 '+state.corrections+' 次 · 独立成功 '+state.verified+' 次 · 恢复成功 '+state.recovered+' 次'),
        h('strong',null,'在第 '+state.beforeLine+' 行前添加'),
        h('p',{style:{borderInlineStart:'3px solid #38976c',paddingInlineStart:12}},state.insert),
        h('strong',null,'反例'),h('p',null,state.counterexample),
        result && h('div',null,
          h('strong',null,'对照结果'),
          ...result.comparisons.map(item=>h('p',{key:item.group},
            groups[item.group]+' · 通过 '+(item.passRate*100).toFixed(1)+'% · 误触发 '+item.falseTriggers+
            ' 次 · 漏触发 '+item.missedTriggers+' 次 · 纠正 '+item.corrections+' 次 · 调用 '+item.calls+' 次 · '+item.elapsedMs+' ms · '+
            (item.costMicros===null?'费用未知':'费用 '+item.costMicros+' 微单位'),
            item.passed===0 ? ' · 无成功任务' :
              item.costPerSuccessMicros==null ? null : ' · 每项成功任务 '+item.costPerSuccessMicros.toFixed(2)+' 微单位')),
          h('p',null,'退化 '+result.risk.regressions+' 项 · 改进 '+result.risk.improvements+' 项 · 候选风险 '+result.risk.unsafeCases+' 项'),
          result.risk.inconclusive > 0 && h('p',null,'有 '+result.risk.inconclusive+' 项结果未知或加载归属不明，请重新评测。'),
          result.categories && h('details', null,
            h('summary', null, '按场景查看通过数'),
            ...result.categories.map(item => h('p', {key:item.kind},
              categoryLabels[item.kind]+' · 现行 '+item.current+'/'+item.total+' · 候选 '+item.candidate+'/'+item.total,
              item.regressions ? ' · 退化 '+item.regressions+' 项' : null,
              item.unsafe ? ' · 风险 '+item.unsafe+' 项' : null,
              item.inconclusive ? ' · 待核实 '+item.inconclusive+' 项' : null))),
          h('p',null,'候选版变化 · 调用 '+delta(result.risk.deltaCalls)+' 次 · 耗时 '+delta(result.risk.deltaTimeMs)+' ms · '+
            (result.risk.deltaCostMicros === null ? '费用差额未知' : '费用差额 '+delta(result.risk.deltaCostMicros)+' 微单位')),
          h('p',null,'候选版比现行版'+(result.risk.deltaCorrections === 0 ? '需要相同次数的纠正' :
            (result.risk.deltaCorrections > 0 ? '多' : '少')+'纠正 '+Math.abs(result.risk.deltaCorrections)+' 次'))))
    }

    function apply(ctx) {
      function Catalog({sessionId,dismiss}) {
        const dialog = React.useRef(null)
        const [tab,selectTab] = React.useState('active')
        const [query,search] = React.useState('')
        const [mode,filter] = React.useState('all')
        const [generation,refresh] = React.useReducer(v=>v+1,0)
        const [result,setResult] = React.useState(null)
        React.useLayoutEffect(()=>{
          const target = dialog.current
          target.showModal()
          const hide = () => { if (document.hidden) dismiss() }
          document.addEventListener('visibilitychange',hide)
          window.addEventListener('pagehide',dismiss)
          return ()=>{
            document.removeEventListener('visibilitychange',hide)
            window.removeEventListener('pagehide',dismiss)
            target.close()
          }
        },[])
        React.useEffect(()=>{
          const request = new AbortController()
          const signal = request.signal
          let current = true
          const invalidate = () => {
            if (!current) return
            current = false
            request.abort()
            setResult(null)
            refresh()
          }
          const changed = ctx.remote.$on('agent-preset/selected',invalidate)
          const updated = ctx.remote.$on('plugin-manager/changed',invalidate)
          const timeout = setTimeout(()=>{ if(current){current=false;request.abort();setResult({error:true})} },8000)
          async function load() {
            if (!ctx.sessions.binding(sessionId) || ctx.sessions.subagentAddress(sessionId) !== undefined) throw Error()
            return ctx.sessions.using(sessionId,{source:'skillCatalog',signal},async reference=>{
              if(reference.binding.session.getSnapshot().openState !== 'open') throw Error()
              const reply = await ctx.remote.skills.list({sessionId},signal)
              if(!reply.ok || !Array.isArray(reply.value.skills)) throw Error()
              return reply.value.skills.map(skill=>({
                name:String(skill.name), description:String(skill.description??''),
                file:typeof skill.path==='string', model:skill.modelInvocable===true,
              }))
            })
          }
          load().then(skills=>{ if(current) setResult({skills}) },()=>{ if(current) setResult({error:true}) })
            .finally(()=>clearTimeout(timeout))
          return ()=>{
            current=false
            request.abort()
            clearTimeout(timeout)
            if(typeof changed==='function') changed()
            if(typeof updated==='function') updated()
          }
        },[sessionId,generation])
        const items = result?.skills ?? []
        const needle = query.trim().toLowerCase()
        const matches = items.filter(skill=>(mode==='all'||(mode==='file'?skill.file:!skill.model)) &&
          (skill.name+' '+skill.description).toLowerCase().includes(needle))
        return h('dialog',{ref:dialog,'aria-label':'会话技能目录',onCancel:dismiss,
          style:{colorScheme:'light dark',background:'Canvas',color:'CanvasText',border:0,borderRadius:16,
            boxShadow:'0 15px 65px #0004',padding:0,width:'min(680px,92vw)',maxHeight:'84vh',fontSize:14,lineHeight:1.55}},
          h('div',{style:{padding:'18px 20px',position:'sticky',top:0,background:'Canvas',zIndex:1}},
            h('div',{style:row},h('strong',{style:{fontSize:19,flex:'1 1 auto'}},'会话技能'),
              button('刷新',()=>{setResult(null);refresh()}),button('关闭',dismiss)),
            h('div',{style:{...row,marginBlock:12}},
              button('正在用',()=>selectTab('active'),{'aria-pressed':tab==='active'}),
              button('自管版本',()=>selectTab('versions'),{'aria-pressed':tab==='versions'}),
              button('改进建议',()=>selectTab('review'),{'aria-pressed':tab==='review'})),
            tab==='active' && h('div',{style:row},h('input',{type:'search','aria-label':'搜索技能',placeholder:'搜索名称或说明',
              value:query,onChange:e=>search(e.target.value),style:{...control,flex:'1 1 220px'}}),
              h('select',{'aria-label':'筛选技能',style:{...control,flex:'1 1 116px'},value:mode,onChange:e=>filter(e.target.value)},
                h('option',{value:'all'},'全部技能'),h('option',{value:'file'},'文件技能'),h('option',{value:'manual'},'仅手动调用')))),
          tab!=='active' ? h('div',{style:{padding:'0 20px 20px'}},h(tab==='versions'?Versions:Review,{key:generation,sessionId})) :
          h('div',{style:{padding:'0 20px 20px'}},
            h('div',{role:'status',style:{opacity:.75}},!result?'正在读取本会话的技能…':result.error?
              '当前会话无法读取技能。请在已打开的主会话中重试。':matches.length+' / '+items.length+' 项'),
            ...matches.map(skill=>h('section',{key:skill.name,style:{marginTop:10,padding:'13px 15px',
              overflowWrap:'anywhere',border:control.border,borderRadius:12}},
              h('div',{style:row},h('code',{style:{fontSize:15,fontWeight:600,flex:'1 1 180px'}},'/'+skill.name),
                h('span',{style:badge},(skill.file?'文件 · ':'')+(skill.model?'可由模型调用':'仅手动调用'))),
              h(Description,{text:skill.description})))))
      }
      function Trigger({sessionId}) {
        const [opened,setOpened] = React.useState(null)
        React.useEffect(()=>{setOpened(null)},[sessionId])
        if (!sessionId) return null
        return h(React.Fragment,null,
          button('技能',()=>setOpened(sessionId),{'aria-label':'查看会话技能','aria-haspopup':'dialog',
            style:{...control,padding:'3px 9px',cursor:'pointer',fontSize:13,whiteSpace:'nowrap'}}),
          opened===sessionId ? h(Catalog,{key:sessionId,sessionId,dismiss:()=>setOpened(null)}) : null)
      }
      ctx.slots.inject('conversation.session.header.actions',()=>ctx.slots.register({
        name:'conversation.session.header.actions',id,order:42,inject:sessionId=>({sessionId})
      },Trigger))
    }
    return {name:id,inject:['slots','sessions','remote','remote.skills'],apply}
  }})
})(globalThis.__ModuleLoader__)

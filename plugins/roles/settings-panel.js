const {rpc,manualChange}=require("./role-settings.js")
/** @typedef {{name:string, models?:string[], source?:string}} Entry */
/** @typedef {{entries:Entry[],agentRoles:Record<string,string>,revision:string}} Draft */
/** @param {Entry[]} entries @param {string} from @param {string} target */
function reaches(entries,from,target) {
  const seen = new Set([target])
  while (from) {
    if (seen.has(from)) return true
    seen.add(from)
    from = entries.find(item=>item.name===from)?.source || ""
  }
  return false
}

/** @param {WindowContext} ctx @param {UiLibrary} ui @param {()=>void} redraw */
function createRoleEditor(ctx,ui,redraw) {
  /** @param {string} key */
  const tr = key=>ctx.GetService("I18n").T(key)
  /** @type {Draft|undefined} */
  let draft
  let busy=false, feedback="", failed=false
  const newName=ctx.CreateEditor("")
  /** @type {Map<string,{editor:Editor,roles:boolean,show:boolean}>} */
  const searches=new Map()
  let activeSearch=""
  /** @type {Map<string,string[]>} */
  const catalog=new Map()
  /** @param {string} key */
  function fail(key) { failed=true; feedback=tr(key); redraw() }

  const server=ctx.GetService("Server")
  /** @type {Map<Entry,{expected:string[],list?:string[],dirty:boolean,overridden:boolean}>} */
  const manual=new Map()
  /** @type {Set<Entry>} */
  const showAgents=new Set(),showManual=new Set()
  /** @type {Map<Entry,Editor>} */
  const agentFields=new Map()
  /** @type {Map<Entry,Editor>} */
  const manualFields=new Map()
  /** @type {Entry|undefined} */
  let renaming
  const renameField=ctx.CreateEditor("")
  let started=false
  /** @param {boolean} save */
  async function request(save) {
    if (busy || (save && !draft)) return
    busy=true; feedback=""; failed=false; redraw()
    let written=false
    try {
      const changes=Array.from(manual).filter(([,s])=>s.dirty)
      if (save && draft) {
        const entries=draft.entries
        if (entries.some(e=>!e.source && !e.models?.length)) return fail("editor.empty")
        if (entries.some(e=>e.source && reaches(entries,e.source,e.name))) return fail("editor.cycle")
        if (changes.length) {
          const latest=await rpc(server,"overview",{})
          for (const [entry,state] of changes) {
            const before=latest.roles.find(item=>item.name===entry.name)
            if (!before || before.overridden!==state.overridden ||
                JSON.stringify(before.models)!==JSON.stringify(state.expected)) return fail("editor.conflict")
            if (state.list && (!state.list.length || new Set(state.list).size!==state.list.length)) return fail("editor.model")
          }
        }
      }
      const result=await ctx.GetService("Process").RunAsync({
        program:"opencode-roles-config",args:[save?"save":"read"],timeout:10,
        ...(save?{stdin:JSON.stringify(draft)}:{}),
      })
      const data=/** @type {Draft & {error?:string}} */(JSON.parse(result.stdout))
      if (!result.ok || !Array.isArray(data.entries)) return fail("editor."+(data.error || "config"))
      written=save
      if (!save) {
        catalog.clear()
        try {
          const response=await server.RequestAsync("GET","/api/model",undefined,{server:"local"})
          const models=response.json?.data ?? response.json
          if (response.ok && Array.isArray(models)) for (const m of models) {
            if (m.type!=="chat" || !m.providerID || !m.modelID) continue
            catalog.set(m.providerID+"/"+m.modelID,(m.variants || []).map((/** @type {any} */ v)=>v.id))
          }
        } catch { /* Manual model IDs still work without the catalog. */ }
      }
      /** @param {Entry} entry @returns {string[]} */
      const chain=entry=>{
        while (entry.source) {
          const name=entry.source
          const target=data.entries.find(item=>item.name===name)
          if (!target) throw Error("source")
          entry=target
        }
        return entry.models || []
      }
      let snapshot=await rpc(server,"overview",{})
      const matches=()=>snapshot.roles.length===data.entries.length && data.entries.every(e=>
        snapshot.roles.some(r=>r.name===e.name && JSON.stringify(r.fallback)===JSON.stringify(chain(e))))
      if (save) for (const ms of [150,350,750,1500]) {
        if (matches()) break
        await new Promise(resolve=>setTimeout(()=>resolve(undefined),ms))
        snapshot=await rpc(server,"overview",{})
      }
      if (!matches()) return fail(save?"editor.partial":"editor.conflict")
      if (save) for (const [entry,state] of changes) {
        const live=snapshot.roles.find(r=>r.name===entry.name)
        if (!live || live.overridden!==state.overridden) throw Error("conflict")
        const change=manualChange(snapshot.roles,entry.name,state.overridden?state.expected:live.fallback,state.list ?? live.fallback)
        snapshot=await rpc(server,"setModels",change)
        state.dirty=false
      }
      draft=data
      manual.clear(); showAgents.clear(); showManual.clear(); agentFields.clear();manualFields.clear()
      for (const entry of data.entries) {
        const role=snapshot.roles.find(item=>item.name===entry.name)
        if (role) manual.set(entry,{expected:role.models,list:role.overridden?[...role.models]:undefined,
          dirty:false,overridden:role.overridden})
      }
      renaming=undefined
      searches.clear(); newName.SetText("")
      if (save) feedback=tr("editor.saved")
    } catch { fail(written?"editor.partial":"editor.config") }
    finally { busy=false; redraw() }
  }
  /** @param {View} view */
  function render(view) {
    /** @param {string} text @param {()=>void} fn @param {Partial<UiButtonProps>} [props] */
    const button=(text,fn,props={})=>ui.button({text,size:"small",...props,disabled:busy || props.disabled,
      onPress:view.Handler(()=>{if (!busy) {feedback=""; fn(); redraw()}})})
    if (!started) { started=true; void Promise.resolve().then(()=>request(false)) }
    const current=draft
    const entries=current?.entries || []
    function create() {
      const name=newName.Text().trim()
      if (!/^[\p{L}\p{N}_.-]{1,80}$/u.test(name) || ["off","__proto__","constructor","prototype"].includes(name)
          || entries.some(e=>e.name===name)) return fail("editor.name")
      entries.unshift({name,models:[]})
      newName.SetText("")
    }
    /** @param {Entry} entry */
    function card(entry) {
      const name=entry.name, index=entries.indexOf(entry)
      const bindings=current?.agentRoles || {}
      const agents=Object.keys(bindings).filter(agent=>bindings[agent]===name)
      const state=manual.get(entry)
      const agentEditor=/** @type {Editor} */(agentFields.get(entry))
      const manualField=/** @type {Editor} */(manualFields.get(entry))
      if (!searches.has(name)) {
        const editor=ctx.CreateEditor("")
        const state={editor,roles:!!entry.source,show:false}
        editor.Changed.Connect(()=>{activeSearch=name; state.show=true; redraw()})
        editor.FocusChanged.Connect(focused=>{if (focused) {activeSearch=name; state.show=true; redraw()}})
        searches.set(name,state)
      }
      const search=/** @type {NonNullable<ReturnType<typeof searches.get>>} */(searches.get(name))
      const query=search.editor.Text().trim()
      const lower=query.toLowerCase()
      const values=entry.models || []
      const names=search.roles ? entries.filter(e=>!reaches(entries,e.name,name) && e.name!==entry.source).map(e=>e.name)
        : Array.from(catalog.keys()).filter(id=>!values.includes(id))
      const matches=names.filter(id=>id.toLowerCase().includes(lower))
      const custom=!search.roles && /^[^/\s:#]+\/[^/\s:#][^\s:#]*$/.test(query) && !catalog.has(query) && !values.includes(query)
      const candidate=matches.includes(query) || custom ? query : matches.length===1 ? matches[0] : undefined
      function add() {
        if (!candidate) return
        if (search.roles && (state?.overridden || state?.dirty)) return fail("editor.resetFirst")
        if (search.roles) {
          if (reaches(entries,candidate,name) || !entries.some(e=>e.name===candidate)) return fail("editor.cycle")
          delete entry.models
          entry.source=candidate
        } else {
          delete entry.source
          entry.models=[...values,candidate]
          if (custom) catalog.set(candidate,[])
        }
        search.editor.SetText(""); search.show=false
      }
      const group="roles-models-"+name
      return ui.col({key:name,w:"full",gap:6,pad:10,fill:"surface-1",radius:10,border:"border-weak"},[
        ui.row({align:"center",gap:5},[
          renaming===entry ? ui.row({grow:1,gap:4},[
            ui.field({editor:renameField,label:tr("editor.rename"),grow:1,minW:0,disabled:busy}),
            button("✓",()=>{
              const next=renameField.Text().trim()
              if (next===name) {renaming=undefined;return}
              if (!/^[\p{L}\p{N}_.-]{1,80}$/u.test(next) || ["off","__proto__","constructor","prototype"].includes(next)
                  || entries.some(e=>e.name===next)) return fail("editor.name")
              for (const other of entries) if (other.source===name) other.source=next
              for (const agent of agents) bindings[agent]=next
              searches.delete(name); entry.name=next; renaming=undefined
            },{label:tr("editor.rename")}),
            button("×",()=>{renaming=undefined},{label:tr("cancel")}),
          ]) : ui.row({grow:1,role:"button",focusable:true,help:tr("editor.rename"),
            onPress:view.Handler(()=>{
              if (busy) return
              if (state?.overridden || state?.dirty) return fail("editor.resetFirst")
              renameField.SetText(name);renaming=entry;redraw()
            })},[ui.text(name,{role:"heading",weight:"semibold",size:15,grow:1,wrap:true})]),
          ...[-1,1].map(delta=>button(delta<0?"↑":"↓",()=>{
            entries.splice(index+delta,0,...entries.splice(index,1))
          },{disabled:index+delta<0 || index+delta>=entries.length,variant:"ghost"})),
          button("×",()=>{
            if (state?.overridden || state?.dirty) return fail("editor.resetFirst")
            if (agents.length || entries.some(e=>e.source===name)) return fail("editor.inUse")
            entries.splice(entries.indexOf(entry),1); searches.delete(name)
          },{label:tr("editor.remove"),variant:"ghost",help:tr("editor.remove")}),
        ]),
        entry.source && ui.row({align:"center",gap:6},[
          ui.text("↳ "+entry.source,{grow:1,wrap:true}),
          button("×",()=>{delete entry.source; entry.models=[];search.roles=false},{label:tr("editor.unlink")}),
        ]),
        ...values.map((value,i)=>{
          const [base,effort=""]=value.split(":")
          const variants=catalog.get(base.replace(/^openai-codex\//,"openai/"))
          const choices=Array.from(new Set(["",...(variants?.length?variants:["low","medium","high","xhigh","max","persistent"]),effort]))
          return ui.dropZone({key:group+i,group,onDrop:view.Handler(event=>{
            const from=Number(event.data)
            if (busy || event.group!==group || !Number.isInteger(from) || from<0 || from>=values.length || from===i) return
            const after=event.placement==="after" || (event.placement==="inside" && from<i)
            const [moved]=values.splice(from,1)
            values.splice(i-Number(from<i)+Number(after),0,moved); redraw()
          })},[ui.row({w:"full",align:"center",gap:6},[
            ui.dragItem({data:String(i),group,label:base,disabled:busy},[
              ui.text("=",{cursor:"grab",size:17,px:5,help:tr("editor.move")}),
            ]),
            ui.text(base,{grow:1,minW:0,shrink:true,wrap:true,size:12}),
            ui.select({label:"Effort · "+base,w:116,value:effort,disabled:busy,
              options:choices.map(v=>({label:v || "Effort",value:v})),
              onChange:view.Handler(e=>{
                if (busy || e.value===undefined || !choices.includes(e.value)) return
                const next=base+(e.value?":"+e.value:"")
                if (values.some((v,j)=>v===next && i!==j)) return fail("editor.model")
                values[i]=next; redraw()
              })}),
            button("×",()=>values.splice(i,1),{label:tr("editor.removeItem"),variant:"ghost"}),
          ])])
        }),
        ui.row({w:"full",align:"center",gap:6},[
          ui.field({editor:search.editor,grow:1,minW:0,disabled:busy,icon:"search",label:tr("editor.search")+" · "+name,
            placeholder:tr(search.roles?"editor.findRole":"editor.findModel"),clearable:true}),
          button(tr("editor.add"),add,{disabled:!candidate || !query,
            help:!!entry.source!==search.roles?tr("editor.replace"):undefined}),
        ]),
        activeSearch===name && search.show && ui.col({gap:3,w:"full"},[
          button(tr(search.roles?"editor.toModels":"editor.toRoles"),()=>{
            activeSearch=name;search.roles=!search.roles;search.editor.SetText("");search.show=true;search.editor.Focus()
          },{variant:"outline"}),
          !!query && !!entry.source!==search.roles && ui.text(tr("editor.replace"),{color:"status-warning",size:12,wrap:true}),
          ...[...(custom?[query]:[]),...matches.slice(0,7)].map(id=>
            button((!search.roles && !catalog.has(id)?tr("editor.newModel")+" ":"")+id,()=>{
              search.editor.SetText(id);search.show=false
            },{variant:"ghost",help:id})),
        ]),
        button((showAgents.has(entry)?"▾ ":"▸ ")+tr("roleAgents")+" · "+agents.length,()=>{
          if (showAgents.has(entry)) showAgents.delete(entry)
          else { showAgents.add(entry); if (!agentFields.has(entry)) agentFields.set(entry,ctx.CreateEditor("")) }
        },{variant:"ghost-muted"}),
        showAgents.has(entry) && ui.col({w:"full",gap:4},[
          ...agents.map(agent=>ui.row({w:"full",gap:6,align:"center"},[
            ui.text(agent,{grow:1,wrap:true,minW:0}),
            ui.select({label:agent,w:145,value:name,disabled:busy,options:entries.map(e=>({label:e.name,value:e.name})),
              onChange:view.Handler(e=>{
                if (!busy && e.value && entries.some(item=>item.name===e.value)) {bindings[agent]=e.value; redraw()}
              })}),
            button("×",()=>{delete bindings[agent]},{label:tr("unlink")}),
          ])),
          ui.row({w:"full",gap:5},[
            ui.field({editor:agentEditor,grow:1,minW:0,disabled:busy,label:tr("agentName"),placeholder:tr("agentName")}),
            button(tr("link"),()=>{
              const agent=agentEditor.Text().trim()
              if (!agent || Object.prototype.hasOwnProperty.call(bindings,agent) || agent==="__proto__") return fail("duplicateAgent")
              bindings[agent]=name; agentEditor.SetText("")
            }),
          ]),
        ]),
        state && button((showManual.has(entry)?"▾ ":"▸ ")+tr("manual")+(state.list?" · "+state.list.length:""),()=>{
          if (showManual.has(entry)) showManual.delete(entry); else {showManual.add(entry);if (!manualFields.has(entry)) manualFields.set(entry,ctx.CreateEditor(""))}
        },{variant:"ghost-muted"}),
        state && showManual.has(entry) && ui.col({gap:5,w:"full"},[
          !state.list && ui.text(tr("inherit"),{color:"text-weak",wrap:true}),
          ...(state.list || []).map((value,i)=>ui.row({w:"full",gap:4,align:"center"},[
            ui.text(value,{grow:1,wrap:true,minW:0}),
            ...[-1,1].map(delta=>button(delta<0?"↑":"↓",()=>{
              if (!state.list) return
              state.list.splice(i+delta,0,...state.list.splice(i,1)); state.dirty=true
            },{disabled:i+delta<0 || i+delta>=(state.list?.length || 0)})),
            button("×",()=>{state.list?.splice(i,1);state.dirty=true},{label:tr("editor.removeItem")}),
          ])),
          state.list && ui.row({w:"full",gap:6},[
            ui.field({editor:manualField,grow:1,minW:0,label:tr("manual"),disabled:busy,placeholder:"provider/model:effort"}),
            button(tr("editor.add"),()=>{
              const value=manualField.Text().trim()
              if (!value.includes("/") || state.list?.includes(value)) return fail("editor.model")
              state.list?.push(value);state.dirty=true;manualField.SetText("")
            }),
          ]),
          button(tr(state.list?"useFallback":"setList"),()=>{
            state.list=state.list?undefined:[...state.expected];state.dirty=true
          }),
        ]),
      ])
    }
    return ui.col({w:"full",gap:8},[
      !current && failed && button(tr("editor.retry"),()=>void request(false)),
      !!feedback && ui.text(feedback,{role:failed?"alert":"status",color:failed?"status-danger":"status-success",wrap:true}),
      busy && ui.text(tr("loading")),
      current && ui.col({gap:8,w:"full"},[
        ui.row({w:"full",align:"center",gap:6},[
          ui.field({editor:newName,label:tr("editor.roleName"),placeholder:tr("editor.roleName"),grow:1,minW:0,disabled:busy}),
          button(tr("editor.create"),create,{icon:"plus"}),
        ]),
        ui.row({gap:6},[
          button(tr("editor.save"),()=>void request(true),{variant:"primary",disabled:!!renaming}),
          button(tr("editor.discard"),()=>void request(false)),
        ]),
        Array.from(manual.values()).some(s=>s.list) && button(tr("reset"),()=>{
          for (const state of manual.values()) {state.list=undefined;state.dirty=state.overridden}
        },{disabled:!Array.from(manual.values()).some(s=>s.list)}),
        ...entries.map(card),
      ]),
    ])
  }
  return render
}
module.exports={createRoleEditor,reaches}

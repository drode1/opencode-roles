const {rpc}=require("./role-settings.js")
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
  /** @type {Set<Entry>} */
  const showAgents=new Set()
  /** @type {Map<Entry,Editor>} */
  const agentFields=new Map()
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
      if (save && draft) {
        const entries=draft.entries
        if (entries.some(e=>!e.source && !e.models?.length)) return fail("editor.empty")
        if (entries.some(e=>e.source && reaches(entries,e.source,e.name))) return fail("editor.cycle")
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
      draft=data
      showAgents.clear(); agentFields.clear()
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
    const roleOrderGroup="roles-order"
    const modelOrderGroup="roles-models"
    function create() {
      const name=newName.Text().trim()
      if (!/^[\p{L}\p{N}_.-]{1,80}$/u.test(name) || ["off","__proto__","constructor","prototype"].includes(name)
          || entries.some(e=>e.name===name)) return fail("editor.name")
      entries.unshift({name,models:[]})
      newName.SetText("")
    }
    /** @param {Entry} entry @param {number} index */
    function card(entry,index) {
      const name=entry.name
      const bindings=current?.agentRoles || {}
      const agents=Object.keys(bindings).filter(agent=>bindings[agent]===name)
      if (!agentFields.has(entry)) agentFields.set(entry,ctx.CreateEditor(""))
      const agentEditor=/** @type {Editor} */(agentFields.get(entry))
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
      const group=modelOrderGroup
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
              renameField.SetText(name);renaming=entry;redraw()
            })},[ui.text(name,{role:"heading",weight:"semibold",size:15,grow:1,wrap:true})]),
          ui.dragItem({data:String(index),group:roleOrderGroup,label:name,disabled:busy},[
            ui.text("=",{cursor:"grab",size:17,px:5,help:tr("editor.move")}),
          ]),
          button("×",()=>{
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
          const anchorKey="effort:"+JSON.stringify([name,value])
          const label="Effort · "+base
          async function chooseEffort() {
            if (busy) return
            const selected=await ctx.GetService("Menu").OpenAsync({
              anchorKey,label,side:"bottom",align:"start",minWidth:116,
              items:choices.map(v=>({id:"effort:"+v,title:v || "Effort",checked:v===effort})),
            })
            const choice=choices.find(v=>"effort:"+v===selected)
            if (choice===undefined || busy || draft!==current || !entries.includes(entry)
                || entry.models!==values || values[i]!==value) return
            const next=base+(choice?":"+choice:"")
            if (values.some((v,j)=>v===next && i!==j)) return fail("editor.model")
            values[i]=next; redraw()
          }
          return ui.dropZone({key:group+name+i,group,onDrop:view.Handler(event=>{
            const [sourceName,fromText]=String(event.data).split(":")
            const source=entries.find(item=>item.name===sourceName),from=Number(fromText)
            if (busy || event.group!==group || !source || !Number.isInteger(from) || from<0 || from>=(source.models||[]).length) return
            if (source===entry && from===i) return
            const sourceValues=source.models || [], [moved]=sourceValues.splice(from,1)
            if (!entry.models) { entry.models=[]; delete entry.source }
            const targetValues=entry.models
            const after=event.placement==="after" || (event.placement==="inside" && source===entry && from<i)
            const targetIndex=source===entry ? i-Number(from<i)+Number(after) : i+Number(after)
            targetValues.splice(Math.max(0,targetIndex),0,moved); redraw()
          })},[ui.row({w:"full",align:"center",gap:6},[
            ui.dragItem({data:name+":"+i,group,label:base,disabled:busy},[
              ui.text("=",{cursor:"grab",size:17,px:5,help:tr("editor.move")}),
            ]),
            ui.text(base,{grow:1,minW:0,shrink:true,wrap:true,size:12}),
            ui.row({w:132,gap:0,align:"center"},[
              ui.button({key:anchorKey,label,w:104,grow:1,minW:0,text:effort || "Effort",size:"small",
                menuTrigger:true,disabled:busy,onPress:view.Handler(chooseEffort)}),
              ui.iconButton({key:anchorKey+":chevron",label:label+" dropdown",icon:"chevron-down",w:28,size:"small",
                menuTrigger:true,disabled:busy,onPress:view.Handler(chooseEffort)}),
            ]),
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
        ui.col({w:"full",gap:4},[
          ui.text(tr("roleAgents")+" · "+agents.length,{color:"text-muted",size:13}),
          ...agents.map((agent,agentIndex)=>ui.dropZone({key:"agent-drop:"+name+":"+agent,group:"agents-"+name,onDrop:view.Handler(event=>{
            const from=Number(event.data)
            if (busy || event.group!=="agents-"+name || !Number.isInteger(from) || from<0 || from>=agents.length || from===agentIndex) return
            const ordered=[...agents]; const [moved]=ordered.splice(from,1)
            const after=event.placement==="after" || (event.placement==="inside" && from<agentIndex)
            ordered.splice(agentIndex-Number(from<agentIndex)+Number(after),0,moved)
            for (const key of Object.keys(bindings)) if (bindings[key]===name) delete bindings[key]
            for (const key of ordered) bindings[key]=name
            redraw()
          })},[ui.row({w:"full",gap:6,align:"center"},[
            ui.dragItem({data:String(agentIndex),group:"agents-"+name,label:agent,disabled:busy},[
              ui.text("=",{cursor:"grab",size:17,px:5,help:tr("editor.move")}),
            ]),
            ui.text(agent,{grow:1,wrap:true,minW:0}),
            button("×",()=>{delete bindings[agent]},{label:tr("unlink"),variant:"ghost"}),
          ])])),
          ui.row({w:"full",gap:5},[
            ui.field({editor:agentEditor,grow:1,minW:0,disabled:busy,label:tr("agentName"),placeholder:tr("agentName")}),
            button(tr("link"),()=>{
              const agent=agentEditor.Text().trim()
              if (!agent || Object.prototype.hasOwnProperty.call(bindings,agent) || agent==="__proto__") return fail("duplicateAgent")
              bindings[agent]=name; agentEditor.SetText("")
            }),
          ]),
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
        ui.col({gap:8,w:"full",grow:1,minH:0},entries.map((entry,index)=>ui.dropZone({key:"role-drop:"+entry.name,group:roleOrderGroup,onDrop:view.Handler(event=>{
          const from=Number(event.data)
          if (busy || event.group!==roleOrderGroup || !Number.isInteger(from) || from<0 || from>=entries.length || from===index) return
          const [moved]=entries.splice(from,1); const after=event.placement==="after" || (event.placement==="inside" && from<index); entries.splice(index-Number(from<index)+Number(after),0,moved); redraw()
        })},[card(entry,index)]))),
      ]),
    ])
  }
  return render
}
module.exports={createRoleEditor,reaches}

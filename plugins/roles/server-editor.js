/** @typedef {{name:string, models?:string[], source?:string}} Entry */
/** @typedef {{entries:Entry[],protected:string[],revision:string}} Draft */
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
  let opened=false, busy=false, feedback="", failed=false
  const newName=ctx.CreateEditor("")
  /** @type {Map<string,{editor:Editor,roles:boolean,show:boolean}>} */
  const searches=new Map()
  let activeSearch=""
  /** @type {Map<string,string[]>} */
  const catalog=new Map()
  /** @param {string} key */
  function fail(key) { failed=true; feedback=tr(key); redraw() }

  /** @param {boolean} save */
  async function request(save) {
    if (busy || (save && !draft)) return
    busy=true; feedback=""; redraw()
    try {
      const result=await ctx.GetService("Process").RunAsync({
        program:"opencode-roles-config",args:[save?"save":"read"],timeout:10,
        ...(save?{stdin:JSON.stringify(draft)}:{}),
      })
      const data=JSON.parse(result.stdout)
      if (!result.ok || !Array.isArray(data.entries)) {
        fail("editor."+ (data.error || "config"))
        return
      }
      if (!save) {
        catalog.clear()
        try {
          const response=await ctx.GetService("Server").RequestAsync("GET","/api/model",undefined,{server:"local"})
          const models=response.json?.data ?? response.json
          if (response.ok && Array.isArray(models)) for (const m of models) {
            if (m.type!=="chat" || !m.providerID || !m.modelID) continue
            catalog.set(m.providerID+"/"+m.modelID,(m.variants || []).map((/** @type {any} */ v)=>v.id))
          }
        } catch { /* Manual model IDs still work without the catalog. */ }
      }
      draft=data
      searches.clear()
      newName.SetText("")
      failed=false
      if (save) { feedback=tr("editor.saved") }
    } catch { fail("editor.config") }
    finally { busy=false; redraw() }
  }

  /** @param {View} view */
  function render(view) {
    /** @param {string} text @param {()=>void} fn @param {Partial<UiButtonProps>} [props] */
    const button=(text,fn,props={})=>ui.button({text,size:"small",...props,disabled:busy || props.disabled,
      onPress:view.Handler(()=>{if (!busy) {feedback=""; fn(); redraw()}})})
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
      const name=entry.name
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
      const group="roles-models-"+name
      return ui.col({key:name,w:"full",gap:6,pad:10,fill:"surface-1",radius:10,border:"border-weak"},[
        ui.row({align:"center",gap:5},[
          ui.text(name,{role:"heading",weight:"semibold",size:15,grow:1,wrap:true}),
          button("×",()=>{
            if (current?.protected.includes(name) || entries.some(e=>e.source===name)) return fail("editor.inUse")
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
      ])
    }
    return ui.col({w:"full",gap:8},[
      button((opened?"▾ ":"▸ ")+tr("editor.title"),()=>{
        opened=!opened
        if (opened && !draft) void request(false)
      }),
      opened && ui.text(tr("editor.scope"),{color:"text-weak",wrap:true,size:12}),
      opened && !!feedback && ui.text(feedback,{role:failed?"alert":"status",color:failed?"status-danger":"status-success",wrap:true}),
      opened && busy && ui.text(tr("loading")),
      opened && current && ui.col({gap:8,w:"full"},[
        ui.row({w:"full",align:"center",gap:6},[
          ui.field({editor:newName,label:tr("editor.roleName"),placeholder:tr("editor.roleName"),grow:1,minW:0,disabled:busy}),
          button(tr("editor.create"),create,{icon:"plus"}),
        ]),
        ui.row({gap:6},[
          button(tr("editor.save"),()=>void request(true),{variant:"primary"}),
          button(tr("editor.discard"),()=>void request(false)),
        ]),
        ...entries.map(card),
      ]),
    ])
  }
  return render
}
module.exports={createRoleEditor,reaches}

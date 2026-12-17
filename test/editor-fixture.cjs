const assert=require("node:assert/strict")
const {setImmediate}=require("node:timers")
const load=require
const {createRoleEditor}=load("../plugins/roles/settings-panel.js")

function fixture(locale) {
 const tr=load(`../plugins/roles/locales/${locale}.json`)
 const store={revision:"r1",agentRoles:{build:"root"},entries:[
  {name:"root",models:["p/a:low","p/b","p/c"]},{name:"other",models:["p/b"]},{name:"leaf",source:"other"}]}
 const manual=new Map()
 let saved
 const services={
  I18n:{T:(s)=>tr[s]},
  Process:{RunAsync:({args,stdin})=>{
   if(args[0]==="save") saved=JSON.parse(stdin)
   return Promise.resolve({ok:true,stdout:JSON.stringify(saved || store)})
  }},
  Server:{RequestAsync:(method,path,body)=>{
   if(method==="GET") return Promise.resolve({ok:true,json:{data:[{type:"chat",providerID:"p",modelID:"a",variants:[{id:"low"},{id:"high"}]}]}})
   const entries=(saved||store).entries
   const fallback=e=>e.source?fallback(entries.find(other=>other.name===e.source)):e.models
   if(path.endsWith("setModels")){
    const {role,models,expectedModels}=body.input
    const chain=fallback(entries.find(e=>e.name===role))
    assert.deepEqual(expectedModels,manual.get(role)||chain)
    if(JSON.stringify(chain)===JSON.stringify(models))manual.delete(role)
    else manual.set(role,models)
   }
   return {ok:true,json:{output:{roles:entries.map(e=>({name:e.name,overridden:manual.has(e.name),
    models:manual.get(e.name)||fallback(e),fallback:fallback(e)}))}}}
  }},
 }
 const ctx={GetService:(key)=>services[key],CreateEditor:(v)=>{
  let change=()=>{},focus=()=>{}
  return {Changed:{Connect:(f)=>change=f},FocusChanged:{Connect:(f)=>focus=()=>f(true)},
   SetText:(s)=>{v=s;change()},Text:()=>v,Focus:()=>focus()}
 }}
 const ui={}
 for(const type of ["row","col","button","dragItem","dropZone","field","select"]) ui[type]=(props,children=[])=>({...props,type,children})
 ui.text=(text,p)=>({...p,text})
 const render=createRoleEditor(ctx,ui,()=>{})
 const flatten=(item)=>item?[item,...(item.children||[]).flatMap(flatten)]:[]
 const nodes=()=>flatten(render({Handler:(f)=>f}))
 const press=(text)=>nodes().find(n=>n.text===text && n.onPress && !n.disabled).onPress()
 const search=(name)=>nodes().find(n=>n.label===tr["editor.search"]+" · "+name).editor
 const tick=()=>new Promise(r=>setImmediate(r))
 return {tr,press,nodes,search,manual,read:()=>saved,open:async()=>{nodes();await tick()},save:async()=>{press(tr["editor.save"]);await tick()}}
}

module.exports={fixture}

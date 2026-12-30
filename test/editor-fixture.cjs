const assert=require("node:assert/strict")
const {setImmediate}=require("node:timers")
const {loadGui}=require("./gui-module.mjs")

function fixture(locale) {
 const tr=require(`../plugins/roles/locales/${locale}.json`)
 const store={revision:"r1",agentRoles:{build:"root"},entries:[
  {name:"root",models:["p/a:low","p/b","p/c"]},{name:"other",models:["p/b"]},{name:"leaf",source:"other"}]}
 const requests=[]
 let saved
 const menu={opened:[],next:null}
 const services={
  Menu:{OpenAsync:spec=>{menu.opened.push(spec);return Promise.resolve(menu.next)}},
  I18n:{T:(s)=>tr[s]},
  Process:{RunAsync:({args,stdin})=>{
   if(args[0]==="save") saved=JSON.parse(stdin)
   return Promise.resolve({ok:true,stdout:JSON.stringify(saved || store)})
  }},
  Server:{RequestAsync:(method,path)=>{
   if(path.startsWith("/api/plugin")) return Promise.resolve({ok:true,json:{data:[{id:"roles"}]}})
   if(method==="GET") return Promise.resolve({ok:true,json:{data:[{type:"chat",providerID:"p",modelID:"a",variants:[{id:"low"},{id:"high"}]}]}})
   const entries=(saved||store).entries
   const fallback=e=>e.source?fallback(entries.find(other=>other.name===e.source)):e.models
   requests.push(path)
   assert.ok(path.endsWith("/overview"))
   return {ok:true,json:{output:{roles:entries.map(e=>({name:e.name,overridden:e.name==="root",
    models:e.name==="root"?["p/custom"]:fallback(e),fallback:fallback(e)}))}}}
  }},
 }
 const ctx={GetService:(key)=>services[key],CreateEditor:(v)=>{
  let change=()=>{},focus=()=>{}
  return {Changed:{Connect:(f)=>change=f},FocusChanged:{Connect:(f)=>focus=()=>f(true)},
   SetText:(s)=>{v=s;change()},Text:()=>v,Focus:()=>focus()}
 }}
 const ui={}
 for(const type of ["row","col","button","iconButton","dragItem","dropZone","field","select"]) ui[type]=(props,children=[])=>({...props,type,children})
 ui.text=(text,p)=>({...p,text})
 ui.icon=(icon,p)=>({...p,type:"icon",icon})
 const {createRoleEditor}=loadGui("settings-panel",{"@opencode/ui":ui})
 const render=createRoleEditor(ctx,()=>{})
 const flatten=(item)=>item?[item,...(item.children||[]).flatMap(flatten)]:[]
 const nodes=()=>flatten(render({Handler:(f)=>f}))
 const press=(text)=>nodes().find(n=>(n.text===text || n.label===text) && n.onPress && !n.disabled).onPress()
 const search=(name)=>nodes().find(n=>n.label===tr["editor.search"]+" · "+name).editor
 const tick=()=>new Promise(r=>setImmediate(r))
 return {tr,press,nodes,search,menu,requests,read:()=>saved,open:async()=>{nodes();await tick()},save:async()=>{press(tr["editor.save"]);await tick()}}
}

module.exports={fixture}

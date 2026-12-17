const {test}=require("node:test")
const assert=require("node:assert/strict")
const {setImmediate}=require("node:timers")
const load=require
const {createRoleEditor,reaches}=load("../plugins/roles/server-editor.js")

function fixture(locale) {
 const tr=load(`../plugins/roles/locales/${locale}.json`)
 const store={revision:"r1",protected:["root"],entries:[
  {name:"root",models:["p/a:low","p/b","p/c"]},{name:"other",models:["p/b"]},{name:"leaf",source:"other"}]}
 let saved
 const services={
  I18n:{T:(s)=>tr[s]},
  Process:{RunAsync:({args,stdin})=>{
   if(args[0]==="save") saved=JSON.parse(stdin)
   return Promise.resolve({ok:true,stdout:JSON.stringify(saved || store)})
  }},
  Server:{RequestAsync:()=>Promise.resolve({ok:true,json:{data:[{type:"chat",providerID:"p",modelID:"a",variants:[{id:"low"},{id:"high"}]}]}})},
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
 return {tr,press,nodes,search,read:()=>saved,open:async()=>{press("▸ "+tr["editor.title"]);await tick()},save:async()=>{press(tr["editor.save"]);await tick()}}
}

for(const locale of ["ru","en"]){
 test(locale+": grips, effort, name creation, custom model and exclusive links",async()=>{
  const {tr,nodes,press,search,open,save,read}=fixture(locale)
  await open()
  const drops=nodes().filter(n=>n.type==="dropZone")
  const grip=drops[0].children[0].children[0]
  assert.equal(grip.type,"dragItem")
  assert.equal(grip.children[0].text,"=")
  drops[2].onDrop({group:"another",data:"0",placement:"after"})
  assert.equal(nodes().find(n=>n.type==="select").value,"low")
  drops[2].onDrop({group:grip.group,data:grip.data,placement:"after"})
  nodes().find(n=>n.label==="Effort · p/a").onChange({value:"high"})
  nodes().find(n=>n.label===tr["editor.roleName"]).editor.SetText("check")
  press(tr["editor.create"])
  search("check").SetText("new/custom-id")
  press(tr["editor.newModel"]+" new/custom-id")
  press(tr["editor.add"])
  await save()
  assert.deepEqual(read().entries[0],{name:"check",models:["new/custom-id"]})
  assert.deepEqual(read().entries[1].models,["p/b","p/c","p/a:high"])
  search("other").Focus()
  press(tr["editor.toRoles"])
  search("other").SetText("leaf")
  assert.ok(!nodes().some(n=>n.text==="leaf" && n.type==="button"))
  search("other").SetText("root")
  press("root")
  press(tr["editor.add"])
  await save()
  assert.deepEqual(read().entries[2],{name:"other",source:"root"})
  search("other").Focus()
  press(tr["editor.toModels"])
  search("other").SetText("p/a")
  press("p/a")
  press(tr["editor.add"])
  nodes().find(n=>n.label===tr["editor.remove"]).onPress()
  await save()
  assert.deepEqual(read().entries[1],{name:"other",models:["p/a"]})
  assert.equal(read().entries.length,3)
 })
}
test("indirect links cannot form a cycle",()=>{
 const entries=[{name:"a",source:"b"},{name:"b",source:"c"},{name:"c",models:["p/m"]}]
 assert.ok(reaches(entries,"a","c"))
 assert.ok(reaches(entries,"b","b"))
 assert.ok(!reaches(entries,"c","a"))
})

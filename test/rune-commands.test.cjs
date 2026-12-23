const {test}=require("node:test")
const assert=require("node:assert/strict")
const {readFileSync}=require("node:fs")
const {createRequire}=require("node:module")
const {runInNewContext}=require("node:vm")
const entry=require.resolve("../plugins/roles/init.js")
const local=createRequire(entry)

function launch(choice,change=false){
 const calls=[],commands={},pages=[],mod={}
 let session={id:"ses_a",serverId:"local",directory:"/project"}
 const services={
  Server:{RequestAsync:(method,path,body,opts)=>{
   calls.push({method,path,body,opts})
   return Promise.resolve({ok:true,json:{output:{roles:[{name:"default",models:["p/a:high"]}],session:{role:"default"}}}})
  }},
  Dialog:{SelectAsync:spec=>{
   assert.equal(spec.options[1].description,"p/a:high")
   assert.equal(spec.value,"default")
   if(change) session={...session,id:"ses_b"}
   return choice
  },AlertAsync:()=>assert.fail("unexpected error")},
  Sessions:{Routed:()=>session},Layout:{OpenSettings:id=>calls.push(id)},
  I18n:{T:key=>key},
 }
 runInNewContext(readFileSync(entry,"utf8"),{module:mod,require:key=>key==="@opencode/plugin"?{defineWindow:f=>f}:key==="@opencode/ui"?{}:local(key),encodeURIComponent})
 mod.exports({Disposing:{Connect(){}},GetService:k=>{assert.ok(services[k],k);return services[k]},
  CreateEditor:()=>({}),AddCommand:c=>commands[c.slash.name]=c.run,
  AddSettingsPage:p=>{pages.push(p);return {Refresh(){}}}})
 return {commands,calls,pages}
}
test("/roles opens the single settings page without local configuration",()=>{
 const h=launch(null)
 h.commands.roles()
 assert.equal(h.pages.length,1)
 assert.equal(h.calls[0],h.pages[0].id)
})
test("/role selects on the routed server and reads the server's current model list",async()=>{
 const h=launch("default")
 await h.commands.role()
 assert.deepEqual(h.calls.map(c=>c.path),["/api/plugin?location%5Bdirectory%5D=%2Fproject","/api/rpc/roles.settings/overview","/api/rpc/roles.settings/select"])
 for(const c of h.calls.slice(1)){
  assert.equal(c.opts.server,"local")
  assert.equal(c.opts.directory,"/project")
  assert.equal(c.body.input.sessionID,"ses_a")
 }
 assert.equal(h.calls[2].body.input.role,"default")
})
test("off is an explicit server command",async()=>{
 const h=launch("")
 await h.commands.role()
 assert.equal(h.calls[2].path,"/api/session/ses_a/command")
 assert.equal(h.calls[2].body.text,"off")
})
test("cancellation, stale route and unknown role never write",async()=>{
 for(const h of [launch(null),launch("default",true),launch("forged")]){
  await h.commands.role()
  assert.equal(h.calls.filter(c=>c.method==="POST").length,1)
 }
})

const {test}=require("node:test")
const assert=require("node:assert/strict")
const {loadGui}=require("./gui-module.mjs")
const {rpc}=loadGui("role-settings")
test("unavailable or invalid server replies never become empty snapshots",async()=>{
 for(const response of [{ok:false},{ok:true,json:{output:{}}}]) {
  await assert.rejects(rpc({RequestAsync:()=>response},"overview",{}))
 }
})

test("overview waits until the server lists the started plugin",async()=>{
 const paths=[];let listed=0
 const server={RequestAsync:(method,path)=>{
  paths.push(method+" "+path.split("?")[0])
  if(method==="GET") return {ok:true,json:{data:++listed<2 ? [] : [{id:"roles"}]}}
  return {ok:true,json:{output:{roles:[]}}}
 }}
 await rpc(server,"overview",{})
 assert.deepEqual(paths,["GET /api/plugin","GET /api/plugin","POST /api/rpc/roles.settings/overview"])
})

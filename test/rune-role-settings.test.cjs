const {test}=require("node:test")
const assert=require("node:assert/strict")
const {manualChange,rpc}=require("../plugins/roles/role-settings.js")
const roles=[{name:"a",models:["p/m"]}]
test("manual lists use optimistic comparisons and reject invalid rows",()=>{
 const input=manualChange(roles,"a",["p/m"],["p/b"])
 assert.deepEqual(input,{role:"a",expectedModels:["p/m"],models:["p/b"]})
 for(const models of [[],["p/m","p/m"]]) assert.throws(()=>manualChange(roles,"a",["p/m"],models))
 assert.throws(()=>manualChange(roles,"a",["p/old"],["p/m"]))
 assert.throws(()=>manualChange(roles,"missing",[],["p/m"]))
})
test("unavailable or invalid server replies never become empty snapshots",async()=>{
 for(const response of [{ok:false},{ok:true,json:{output:{}}}]) {
  await assert.rejects(rpc({RequestAsync:()=>response},"overview",{}))
 }
})

const {test}=require("node:test")
const assert=require("node:assert/strict")
const {rpc}=require("../plugins/roles/role-settings.js")
test("unavailable or invalid server replies never become empty snapshots",async()=>{
 for(const response of [{ok:false},{ok:true,json:{output:{}}}]) {
  await assert.rejects(rpc({RequestAsync:()=>response},"overview",{}))
 }
})

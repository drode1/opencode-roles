/** @typedef {{name:string,models:string[],fallback:string[],overridden:boolean}} Role */
/** @param {ServerService} server @param {string} method @param {object} input
 * @param {{server:string,directory?:string}} [options]
 * @returns {Promise<{roles:Role[],session?:{role?:string}}>} */
async function rpc(server,method,input,options={server:"local"}) {
  const request=()=>server.RequestAsync("POST","/api/rpc/roles.settings/"+method,{input},options)
  let response=await request()
  if (method==="overview") for (const ms of [100,250,500,1000]) {
    if (response.ok || response.json?.type!=="rpc.unavailable") break
    await new Promise(resolve=>setTimeout(()=>resolve(undefined),ms))
    response=await request()
  }
  const snapshot=response.json?.output
  if (!response.ok || !Array.isArray(snapshot?.roles)) throw Error("roles.settings/"+method)
  return snapshot
}

/** @param {Role[]} roles @param {string} name @param {string[]} expected @param {string[]} models */
function manualChange(roles,name,expected,models) {
  const role=roles.find(item=>item.name===name)
  if (!role || !models.length || new Set(models).size!==models.length ||
      JSON.stringify(role.models)!==JSON.stringify(expected)) throw Error("stale_models")
  return {role:name,expectedModels:expected,models}
}
module.exports={rpc,manualChange}

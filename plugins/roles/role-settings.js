/** @typedef {{name:string,models:string[],fallback:string[]}} Role */
/** @param {ServerService} server @param {string} method @param {object} input
 * @param {{server:string,directory?:string}} [options]
 * @returns {Promise<{roles:Role[],session?:{role?:string}}>} */
async function rpc(server,method,input,options={server:"local"}) {
  const request=()=>server.RequestAsync("POST","/api/rpc/roles.settings/"+method,{input},options)
  let response=await request()
  if (method==="overview") for (const ms of [100,250,500,1000,2000]) {
    if (response.ok || response.json?.type!=="rpc.unavailable") break
    await new Promise(resolve=>setTimeout(()=>resolve(undefined),ms))
    response=await request()
  }
  const snapshot=response.json?.output
  if (!response.ok || !Array.isArray(snapshot?.roles)) throw Error("roles.settings/"+method)
  return snapshot
}

module.exports={rpc}

/** @typedef {{name:string,models:string[],fallback:string[]}} Role */
// A location starts its server plugins lazily and their RPC answers 400 until then; /api/plugin lists the started ones.
/** @param {ServerService} server @param {{server:string,directory?:string}} options */
async function waitForPlugin(server,options) {
  const path="/api/plugin"+(options.directory ? "?location%5Bdirectory%5D="+encodeURIComponent(options.directory) : "")
  for (let attempt=0;attempt<60;attempt++) {
    const response=await server.RequestAsync("GET",path,undefined,options)
    const plugins=response.json?.data
    if (!response.ok || !Array.isArray(plugins) || plugins.some((/** @type {any} */ p)=>p.id==="roles")) return
    await new Promise(resolve=>setTimeout(()=>resolve(undefined),250))
  }
}

/** @param {ServerService} server @param {string} method @param {object} input
 * @param {{server:string,directory?:string}} [options]
 * @returns {Promise<{roles:Role[],session?:{role?:string}}>} */
async function rpc(server,method,input,options={server:"local"}) {
  const request=()=>server.RequestAsync("POST","/api/rpc/roles.settings/"+method,{input},options)
  if (method==="overview") await waitForPlugin(server,options)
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

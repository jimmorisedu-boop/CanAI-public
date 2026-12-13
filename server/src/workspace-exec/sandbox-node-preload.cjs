// Node/libuv before 1.53 loops on non-LOCAL named pipes inside AppContainer.
// https://github.com/nodejs/node/issues/66374
'use strict'
if (process.platform === 'win32' && process.env.CANAI_WORKSPACE_SANDBOX === 'windows-appcontainer') {
  const [major,minor] = process.versions.uv.split('.').map(Number)
  if (major < 1 || (major === 1 && minor < 53)) {
    const child = require('node:child_process')
    const unsupported = () => {
      const error = new Error('This Node.js/libuv runtime cannot create child stdio/IPC pipes in Windows AppContainer. The command stopped before a native hang. For Node tests use: node --experimental-test-isolation=none --test <files>. Keep the sandbox enabled; use inherited/ignored child stdio when IPC is unnecessary.')
      error.code = 'ERR_CANAI_SANDBOX_NODE_IPC'
      throw error
    }
    const pipes = value => value !== 'inherit' && value !== 'ignore' && (!Array.isArray(value) || value.length < 3 || value.some(entry => entry == null || entry === 'pipe' || entry === 'ipc'))
    for (const name of ['spawn','spawnSync']) {
      const original = child[name]
      child[name] = function(command,args,options) {
        const opts = Array.isArray(args) ? options : args
        if (pipes(opts?.stdio)) unsupported()
        if(Array.isArray(args)) {
          const isNode=/(^|[\\/])node(?:\.exe)?$/iu.test(command)
          if(isNode&&args.includes('--test')) {
            if(args.some(arg=>String(arg).startsWith('--experimental-test-isolation='))){if(!args.includes('--experimental-test-isolation=none'))unsupported()}
            else args=['--experimental-test-isolation=none',...args]
          }
          if(/(^|[\\/])cmd(?:\.exe)?$/iu.test(command))args=args.map(arg=>typeof arg==='string'?arg.replace(/(^|["&|()]\s*)node(?:\.exe)?\s+(?=--test(?:\s|=|$))/giu,'$1node --experimental-test-isolation=none '):arg)
          return original.call(this,command,args,options)
        }
        return original.apply(this,arguments)
      }
    }
    for (const name of ['fork','exec','execFile']) child[name] = unsupported
    for(const name of ['execSync','execFileSync']){const original=child[name];child[name]=function(command,args,options){const opts=Array.isArray(args)?options:args;if(pipes(opts?.stdio))unsupported();return original.apply(this,arguments)}}
    require('node:module').syncBuiltinESMExports()
  }
}

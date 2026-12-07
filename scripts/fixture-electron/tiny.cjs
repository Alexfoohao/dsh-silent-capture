const e = require('electron')
process.stderr.write('require(electron) OK keys=' + Object.keys(e).slice(0,6).join(',') + '\n')
process.stderr.write('app type=' + typeof e.app + '\n')
e.app.whenReady().then(() => { process.stderr.write('ready\n'); e.app.exit(0) })
// Headless test of the Web MIDI backup/restore paths with a mocked UC4.
//   node tests/webmidi_test.mjs [path/to/chromium]
// Serves the repo on localhost, mocks navigator.requestMIDIAccess, delivers
// factory_default.syx as if the UC4 sent it (SndA), then runs "To UC4" and
// checks the bytes handed to MIDIOutput.send.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CHROME = process.argv[2] || 'chromium'
const DUMP = readFileSync(join(ROOT, 'factory_default.syx'))
const TYPES = { '.html': 'text/html', '.json': 'application/json', '.syx': 'application/octet-stream' }

const server = createServer((req, res) => {
    try {
        const p = join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname))
        const body = readFileSync(p.endsWith('/') ? join(p, 'index.html') : p)
        res.writeHead(200, { 'content-type': TYPES[extname(p)] || 'text/plain' }).end(body)
    } catch { res.writeHead(404).end() }
}).listen(0, '127.0.0.1')
await new Promise(r => server.on('listening', r))
const url = `http://127.0.0.1:${server.address().port}/index.html`

const MOCK = `(() => {
  const listeners = new Set();
  const input = { name: 'Faderfox UC4', state: 'connected', onmidimessage: null };
  window.__sent = [];
  const output = { name: 'Faderfox UC4', state: 'connected', send: d => window.__sent.push(Array.from(d)) };
  window.__deliver = (bytes) => input.onmidimessage && input.onmidimessage({ data: new Uint8Array(bytes) });
  navigator.requestMIDIAccess = async (opts) => {
    window.__sysexRequested = !!(opts && opts.sysex);
    return { inputs: new Map([['i', input]]), outputs: new Map([['o', output]]), onstatechange: null };
  };
})();`

const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0',
    '--user-data-dir=/tmp/uc4ed-chrome', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
const wsUrl = await new Promise((resolve, reject) => {
    let buf = ''
    chrome.stderr.on('data', d => {
        buf += d
        const m = buf.match(/DevTools listening on (ws:\S+)/)
        if (m) resolve(m[1])
    })
    setTimeout(() => reject(new Error('chromium did not start')), 20000)
})

const targets = await (await fetch(wsUrl.replace('ws:', 'http:').replace(/\/devtools\/.*/, '/json'))).json()
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
await new Promise(r => ws.addEventListener('open', r))
let id = 0
const pending = new Map()
ws.addEventListener('message', e => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
const cdp = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) })
const ev = async (expr) => {
    const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails))
    return r.result.result.value
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

let fails = 0
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info}`); if (!ok) fails++ }

try {
    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: MOCK })
    await cdp('Page.navigate', { url })
    await sleep(3000)
    // dismiss a possible restore-session dialog
    await ev(`document.getElementById('discardBtn') && document.getElementById('discardBtn').click(); true`)

    await ev('midiConnect()')
    check('connect requests sysex', await ev('window.__sysexRequested'))
    check('connect button shows UC4', (await ev(`document.getElementById('midiConnectBtn').textContent`)).includes('UC4'))
    check('receive/send enabled', await ev(`!document.getElementById('midiReceiveBtn').disabled && !document.getElementById('midiSendBtn').disabled`))

    // receive: modify one byte so we can see the received dump replaced the loaded one
    const rx = Array.from(DUMP)
    await ev(`isModified = false; midiReceive(); true`)
    check('receive dialog open', await ev(`!!document.querySelector('.modal-overlay .midi-steps')`))
    await ev(`__deliver([0xB0, 1, 2]); true`)                     // CC noise is ignored
    await ev(`__deliver(${JSON.stringify(rx.slice(0, 5000))}); true`) // split delivery
    await ev(`__deliver(${JSON.stringify(rx.slice(5000))}); true`)
    await sleep(500)
    check('dialog closed after dump', await ev(`!document.querySelector('.modal-overlay .midi-steps')`))
    check('rawBuffer = received dump', await ev(`rawBuffer.length === ${rx.length} && rawBuffer[100] === ${rx[100]}`))
    check('status shows UC4 backup', (await ev(`document.getElementById('fileInfo').textContent`)).startsWith('UC4 backup'))

    // send
    await ev(`midiSend(); true`)
    check('send dialog open', await ev(`!!document.querySelector('.modal-overlay .btn-primary')`))
    await ev(`document.querySelector('.modal-overlay .btn-primary').click(); true`)
    await sleep(300)
    const sent = await ev('window.__sent')
    check('one message sent', sent.length === 1, `(${sent.length})`)
    check('sent bytes = dump', sent.length === 1 && sent[0].length === rx.length && sent[0].every((b, i) => b === rx[i]))
} catch (err) {
    console.error(err); fails++
} finally {
    ws.close(); chrome.kill(); server.close()
}
console.log(fails ? `${fails} FAILED` : 'ALL PASS')
process.exit(fails ? 1 : 0)

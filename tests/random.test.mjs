// Random work on a project, then every "back" is compared with a reference copy, byte for byte.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unhappen-random-')))
process.env.UNHAPPEN_HOME = path.join(base, 'store')
const { Store, main } = await import('../skills/unhappen/scripts/unhappen.mjs')
let seed = Number(process.env.SEED || 7)
const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n }
function read(dir, rel = '', out = {}) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name, p = path.join(dir, r); if (e.isDirectory()) read(dir, r, out); else out[r] = e.isSymbolicLink() ? '-> ' + fs.readlinkSync(p) : (fs.statSync(p).mode & 0o777) + ':' + fs.readFileSync(p, 'latin1') }
  return out
}
test('every exact return matches the reference copy', () => {
  const dir = path.join(base, 'p'), say = console.log
  fs.mkdirSync(dir); const store = new Store(dir), want = []
  const names = ['a.txt', 'b.js', 'd/a.txt', 'd/e/x', 'd/e/y', 'ünï/ملف.txt', 'sp ace/q?.md', '.env']
  const act = () => {
    const f = path.join(dir, names[rnd(names.length)]), k = rnd(9)
    try {
      if (k < 5) { fs.mkdirSync(path.dirname(f), { recursive: true }); if (fs.existsSync(f) && fs.lstatSync(f).isSymbolicLink()) fs.rmSync(f); fs.writeFileSync(f, Buffer.from(Array.from({ length: rnd(200) }, () => rnd(256)))) }
      else if (k === 5) fs.rmSync(path.join(dir, ['d', 'd/e', 'ünï'][rnd(3)]), { recursive: true, force: true })
      else if (k === 6) fs.chmodSync(f, rnd(2) ? 0o755 : 0o644)
      else if (k === 7) fs.rmSync(f, { force: true })
      else { fs.rmSync(f, { recursive: true, force: true }); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.symlinkSync('a.txt', f) }
    } catch (e) { if (!['ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'ELOOP'].includes(e.code)) throw e }
  }
  try {
    console.log = () => {}
    for (let i = 0; i < 60; i++) { for (let j = rnd(4); j >= 0; j--) act(); store.lock(() => { const s = store.record('tool', 'step ' + i); want[s.n] = read(dir) }) }
    const known = Object.keys(want).map(Number)
    for (let i = 0; i < 60; i++) {
      const n = known[rnd(known.length)], before = read(dir)
      main(['back', String(n), '--project', dir]); assert.equal(process.exitCode ?? 0, 0); assert.deepEqual(read(dir), want[n], `back ${n}`)
      if (rnd(2) && JSON.stringify(before) !== JSON.stringify(want[n])) { main(['redo', '--project', dir]); assert.deepEqual(read(dir), before, `redo after back ${n}`) }
      act()
    }
  } finally { console.log = say; process.exitCode = 0; fs.rmSync(base, { recursive: true, force: true }) }
})

#!/usr/bin/env node
// Unhappen: a copy of your files before every step of a coding agent, and a way back from any of them.
// No dependencies, no network. Copies live in ~/.unhappen, never in your project.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createHash, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MB = 1024 * 1024
const HOME = path.resolve(process.env.UNHAPPEN_HOME || path.join(os.homedir(), '.unhappen'))
// A setting that is not a positive number would switch a limit off or delete too much, so it is not used.
const badSettings = []
const setting = (name, normal) => { const raw = process.env[name]; if (raw === undefined || raw === '') return normal; const n = Number(raw); if (Number.isFinite(n) && n > 0) return n; badSettings.push(`${name} is not a number above 0, so ${normal} is used`); return normal }
const MAX_FILE = Math.floor(setting('UNHAPPEN_MAX_FILE_MB', 25) * MB)
const MAX_FILES = setting('UNHAPPEN_MAX_FILES', 60000)
const MAX_STORE = setting('UNHAPPEN_MAX_STORE_MB', 2048) * MB
const KEEP_DAYS = setting('UNHAPPEN_KEEP_DAYS', 14)
const FIRST_COPY_MS = setting('UNHAPPEN_TIME_MS', 20000)
const KEEP_STEPS = 20

// Folders a tool can rebuild. Everything else is copied, ignored by git or not.
const REBUILT = new Set(['.git', '.hg', '.svn', 'node_modules', '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', '.gradle', 'Pods', 'DerivedData', '.dart_tool', '.terraform', '.pnpm-store', '.yarn', 'bower_components'])
const PACKED = /\.(png|jpe?g|gif|webp|avif|mp4|mov|webm|mp3|m4a|zip|gz|br|7z|rar|woff2?|pdf|docx|xlsx|pptx|jar)$/i

class Stop extends Error {}
const clean = (s, n = 160) => { const t = String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/ {2,}/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }
const sha = b => createHash('sha256').update(b).digest('hex')
const plural = (n, w) => `${n} ${n === 1 ? w : w.split(' or ').map(x => x + 's').join(' or ')}`
const size = n => n >= MB ? (n / MB).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B'
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const bare = o => Object.assign(Object.create(null), o) // a file may be called "constructor"
const stampOf = st => `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`
const lstat = p => { try { return fs.lstatSync(p, { bigint: true }) } catch { return null } }
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return d } }
function writeAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try { fs.writeFileSync(tmp, data, { mode, flag: 'wx' }); fs.renameSync(tmp, file) } catch (e) { fs.rmSync(tmp, { force: true }); throw e }
}

// A process that is younger than the lock is not the one that made it: the number was used again.
function startedAfter(pid, when) {
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }), t = Date.parse(r.stdout ?? '')
  return Number.isFinite(t) && t > when + 2000
}

// ---------- the store ----------
export class Store {
  constructor(project) {
    this.project = fs.realpathSync(project)
    this.dir = path.join(HOME, clean(path.basename(this.project), 40).replace(/[^\w.-]+/g, '-') + '-' + sha(this.project).slice(0, 12))
    this.logFile = path.join(this.dir, 'steps.jsonl')
  }
  exists() { return fs.existsSync(this.logFile) }
  open() {
    for (const d of [HOME, this.dir, path.join(this.dir, 'files'), path.join(this.dir, 'trees'), path.join(this.dir, 'changes')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    const p = path.join(this.dir, 'project.json')
    if (!fs.existsSync(p)) writeAtomic(p, JSON.stringify({ project: this.project, ino: String(lstat(this.project)?.ino) }))
  }
  lock(fn, wait = 25000) {
    this.open()
    const lock = path.join(this.dir, 'lock'), until = Date.now() + wait
    let looked = 0
    for (;;) {
      try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); break } catch (e) {
        if (e.code !== 'EEXIST') throw e
        const pid = Number((() => { try { return fs.readFileSync(lock, 'utf8') } catch { return 0 } })())
        const age = Date.now() - Number(lstat(lock)?.mtimeMs ?? Date.now())
        let alive = true
        if (pid) try { process.kill(pid, 0) } catch (x) { alive = x.code === 'EPERM' }
        if (pid && alive && age > 3000 && Date.now() - looked > 2000) { looked = Date.now(); alive = !startedAfter(pid, Date.now() - age) && age < 15 * 60000 }
        if ((pid && !alive) || (!pid && age > 5000)) { fs.rmSync(lock, { force: true }); continue }
        if (Date.now() > until) throw new Stop('another Unhappen process is still busy with this project')
        sleep(25)
      }
    }
    try { return fn() } finally { fs.rmSync(lock, { force: true }) }
  }
  steps() {
    let raw = ''
    try { raw = fs.readFileSync(this.logFile, 'utf8') } catch { return [] }
    return raw.split('\n').flatMap(l => { try { return l ? [JSON.parse(l)] : [] } catch { return [] } })
  }
  tree(id) {
    // Two lists are enough to compare. Keeping all of them would fill the memory of a long record.
    this.recent ??= new Map()
    const hit = this.recent.get(id)
    if (hit) return hit
    const t = this.readTree(id)
    this.recent.set(id, t)
    if (this.recent.size > 2) this.recent.delete(this.recent.keys().next().value)
    return t
  }
  // What differs between two lists. Written down once, because a long record asks for it again and again.
  changes(a, b) {
    const p = path.join(this.dir, 'changes', a + '-' + b)
    try { const c = JSON.parse(zlib.gunzipSync(fs.readFileSync(p))); if (Array.isArray(c)) return c } catch {}
    const c = compare(this.tree(a), this.tree(b))
    try { writeAtomic(p, zlib.gzipSync(JSON.stringify(c), { level: 1 })) } catch {}
    return c
  }
  listBytes() {
    let t = 0
    for (const k of ['trees', 'changes']) try { for (const f of fs.readdirSync(path.join(this.dir, k))) t += Number(lstat(path.join(this.dir, k, f))?.size ?? 0) } catch {}
    return t
  }
  readTree(id) {
    try { const t = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(this.dir, 'trees', id)))); return { files: bare(t.files), skipped: t.skipped } } catch { throw new Stop(`the file list of this step cannot be read (${id.slice(0, 8)})`) }
  }
  blobPath(h) { return path.join(this.dir, 'files', h.slice(0, 2), h) }
  has(h) { return fs.existsSync(this.blobPath(h)) }
  put(h, buf, name, again) {
    const p = this.blobPath(h)
    if (!again && fs.existsSync(p)) return
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 })
    const pack = !PACKED.test(name) && buf.length > 64
    writeAtomic(p, Buffer.concat([Buffer.from(pack ? 'z' : 'r'), pack ? zlib.gzipSync(buf, { level: 1 }) : buf]))
  }
  get(h) {
    let b
    try { const raw = fs.readFileSync(this.blobPath(h)); b = raw[0] === 122 ? zlib.gunzipSync(raw.subarray(1)) : raw.subarray(1) } catch { throw new Stop(`a saved copy is missing or damaged (${h.slice(0, 8)})`) }
    if (sha(b) !== h) throw new Stop(`a saved copy is damaged (${h.slice(0, 8)})`)
    return b
  }

  // Walk the project. Unchanged files are recognised by size, times and inode, so they are not read again.
  scan() {
    const cachePath = path.join(this.dir, 'cache.json')
    const cache = readJson(cachePath, { at: 0, files: {} })
    cache.files = bare(cache.files)
    const ignore = ignoreRules(this.project)
    const found = [], skipped = [], started = Date.now()
    const walk = rel => {
      let list
      try { list = fs.readdirSync(path.join(this.project, rel), { withFileTypes: true }) } catch (e) { if (!rel) throw new Stop('the project folder cannot be read'); skipped.push([rel + '/', 'cannot be read']); return }
      const names = new Set(list.map(e => e.name))
      for (const e of list) {
        const r = rel ? rel + '/' + e.name : e.name
        if (e.isDirectory()) {
          if (REBUILT.has(e.name)) { if (e.name !== '.git') skipped.push([r + '/', 'can be rebuilt']); continue }
          if (e.name === 'target' && (names.has('Cargo.toml') || names.has('pom.xml'))) { skipped.push([r + '/', 'can be rebuilt']); continue }
          if (ignore(r, true)) { skipped.push([r + '/', '.unhappenignore']); continue }
          if (path.join(this.project, r) === HOME) continue
          walk(r)
        } else if (e.isFile() || e.isSymbolicLink()) {
          if (e.name === '.git') continue
          if (ignore(r, false)) { skipped.push([r, '.unhappenignore']); continue }
          found.push(r)
          if (found.length > MAX_FILES) throw new Stop(`more than ${MAX_FILES} files here, so nothing is copied. Work in a smaller folder, add a .unhappenignore, or raise UNHAPPEN_MAX_FILES`)
        }
      }
    }
    walk('')
    const tree = bare(), fresh = bare(), todo = []
    this.stamps = bare()
    for (const r of found) {
      const st = lstat(path.join(this.project, r))
      if (!st) continue
      const stamp = this.stamps[r] = stampOf(st)
      if (st.isSymbolicLink()) { try { tree[r] = ['l', fs.readlinkSync(path.join(this.project, r))] } catch { skipped.push([r, 'cannot be read']) } continue }
      if (!st.isFile()) continue
      const mode = Number(st.mode & 0o777n)
      const old = cache.files[r]
      // A file written in the same instant as the last look may have changed without a new stamp: read it again.
      if (old && old[0] === stamp && Number(st.mtimeMs) < cache.at - 50 && this.has(old[1])) { tree[r] = ['f', old[1], mode, Number(st.size)]; fresh[r] = old; continue }
      if (st.size > BigInt(MAX_FILE)) { skipped.push([r, `larger than ${size(MAX_FILE)}`]); continue }
      todo.push([r, stamp, mode, Number(st.size)])
    }
    todo.sort((a, b) => a[3] - b[3])
    for (const [r, stamp, mode] of todo) {
      if (Date.now() - started > FIRST_COPY_MS) { skipped.push([r, 'not copied yet, the next step continues']); continue }
      try {
        const buf = fs.readFileSync(path.join(this.project, r)), h = sha(buf)
        this.put(h, buf, r)
        tree[r] = ['f', h, mode, buf.length]; fresh[r] = [stamp, h]
      } catch (e) { if (e.code === 'ENOENT') continue; if (e.code === 'ENOSPC') throw new Stop('the disk is full'); skipped.push([r, 'cannot be read']) }
    }
    const sorted = bare()
    for (const k of Object.keys(tree).sort()) sorted[k] = tree[k]
    const json = JSON.stringify({ files: sorted, skipped }), id = sha(json).slice(0, 40), p = path.join(this.dir, 'trees', id)
    if (!fs.existsSync(p)) writeAtomic(p, zlib.gzipSync(json, { level: 1 }))
    // Files the person should know about: not the rebuildable folders, not what they excluded.
    const open = skipped.filter(([, w]) => w !== 'can be rebuilt' && w !== '.unhappenignore').map(([r]) => r), told = new Set(cache.open ?? [])
    this.uncovered = { all: open.length, fresh: open.filter(r => !told.has(r)), example: open[0] }
    writeAtomic(cachePath, JSON.stringify({ at: started, files: fresh, open: this.telling ? open : (cache.open ?? []) }))
    return id
  }
  // Must run inside lock(). Records the state of the files right BEFORE something happens.
  record(kind, label, extra = {}, known) {
    const tree = known ?? this.scan(), steps = this.steps(), last = steps.at(-1)
    const step = { n: (last?.n ?? 0) + 1, at: new Date().toISOString(), kind, label: clean(label), tree, ...extra }
    let torn = false
    try { const fd = fs.openSync(this.logFile, 'r'), b = Buffer.alloc(1), len = fs.fstatSync(fd).size; if (len) { fs.readSync(fd, b, 0, 1, len - 1); torn = b[0] !== 10 } fs.closeSync(fd) } catch {}
    fs.appendFileSync(this.logFile, (torn ? '\n' : '') + JSON.stringify(step) + '\n', { mode: 0o600 })
    if (last && last.tree !== tree) try { this.changes(last.tree, tree) } catch {}
    return step
  }
  prune({ days = KEEP_DAYS, max = MAX_STORE } = {}) {
    let steps = this.steps()
    const limit = Date.now() - days * 864e5
    let keep = steps.filter((s, i) => Date.parse(s.at) >= limit || i >= steps.length - 2)
    let removed = this.sweep(keep, steps)
    // The files as they are now do not count: a large project would otherwise lose its history at once.
    const size = () => { let t = this.listBytes(); for (const [, b] of this.blobs()) t += b; let now = 0; for (const h of new Set(Object.values(this.tree(keep.at(-1).tree).files).filter(v => v[0] === 'f').map(v => v[1]))) now += Number(lstat(this.blobPath(h))?.size ?? 0); return t - now }
    let cut = 0
    while (keep.length > KEEP_STEPS && size() > max) { const next = keep.slice(Math.min(Math.ceil(keep.length / 4), keep.length - KEEP_STEPS)); removed += this.sweep(next, keep); cut += keep.length - next.length; keep = next }
    return { steps: steps.length - keep.length, bytes: removed, cut }
  }
  *blobs() {
    const base = path.join(this.dir, 'files')
    for (const d of fs.readdirSync(base)) for (const f of fs.readdirSync(path.join(base, d))) { const p = path.join(base, d, f); yield [p, Number(lstat(p)?.size ?? 0), f] }
  }
  sweep(keep, all) {
    if (keep.length === all.length) return 0
    const trees = new Set(keep.map(s => s.tree)), live = new Set()
    // Read every kept list first: if one cannot be read, nothing is deleted.
    for (const t of trees) for (const v of Object.values(this.tree(t).files)) if (v[0] === 'f') live.add(v[1])
    writeAtomic(this.logFile, keep.map(s => JSON.stringify(s) + '\n').join(''))
    for (const t of fs.readdirSync(path.join(this.dir, 'trees'))) if (!trees.has(t)) fs.rmSync(path.join(this.dir, 'trees', t), { force: true })
    const pairs = new Set(keep.slice(1).map((s, i) => keep[i].tree + '-' + s.tree))
    for (const t of fs.readdirSync(path.join(this.dir, 'changes'))) if (!pairs.has(t)) fs.rmSync(path.join(this.dir, 'changes', t), { force: true })
    let bytes = 0
    for (const [p, s, f] of this.blobs()) if (!live.has(f)) { fs.rmSync(p, { force: true }); bytes += s }
    return bytes
  }
}

function ignoreRules(root) {
  let raw = ''
  try { raw = fs.readFileSync(path.join(root, '.unhappenignore'), 'utf8') } catch { return () => false }
  const rules = raw.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => {
    const dir = l.endsWith('/'), rooted = l.replace(/\/$/, '').includes('/')
    const body = l.replace(/^\/|\/$/g, '').split('**').map(x => x.split('*').map(y => y.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')
    return { dir, re: new RegExp((rooted ? '^' : '(^|/)') + body + '$') }
  })
  return (p, isDir) => rules.some(r => (!r.dir || isDir) && r.re.test(p))
}

// ---------- comparing ----------
const same = (a, b) => a === b || (!!a && !!b && a[0] === b[0] && a[1] === b[1] && (a[0] === 'l' || a[2] === b[2]))
export function compare(a, b) {
  const out = []
  // A file we could not copy is unknown, not deleted.
  const unknown = t => { const f = new Set(), d = []; for (const [p] of t.skipped) p.endsWith('/') ? d.push(p) : f.add(p); return p => f.has(p) || d.some(x => p.startsWith(x)) }
  const ua = unknown(a), ub = unknown(b), grown = new Set(b.skipped.filter(([p]) => !p.endsWith('/')).map(([p]) => p))
  for (const p of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) {
    const x = a.files[p], y = b.files[p]
    if (x && !y && grown.has(p)) { out.push({ path: p, before: x, after: undefined, what: 'not saved' }); continue }
    if (same(x, y) || (!x && ua(p)) || (!y && ub(p))) continue
    out.push({ path: p, before: x, after: y, what: !x ? 'created' : !y ? 'deleted' : 'changed' })
  }
  return out.sort((m, n) => m.path < n.path ? -1 : 1)
}
const count = c => { const n = w => c.filter(x => x.what === w).length; return [['changed', '~'], ['created', '+'], ['deleted', '-'], ['not saved', '?']].filter(([w]) => n(w)).map(([w, s]) => `${s}${n(w)} ${w}`).join('  ') }
const isText = b => !b.subarray(0, 8000).includes(0)
const inTemp = fn => { const t = fs.mkdtempSync(path.join(os.tmpdir(), 'unhappen-')); try { return fn(t) } finally { fs.rmSync(t, { recursive: true, force: true }) } }
const git = (args, cwd) => spawnSync('git', args, { cwd, maxBuffer: 64 * MB, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_CEILING_DIRECTORIES: path.dirname(cwd) } })

// Three-way merge: the file now, minus what the step did. null when both touched the same lines.
function takeOut(store, before, after, now) {
  const [A, B, C] = [before, after, now].map(v => store.get(v[1]))
  if (![A, B, C].every(isText)) return null
  return inTemp(t => {
    fs.writeFileSync(path.join(t, 'now'), C); fs.writeFileSync(path.join(t, 'after'), B); fs.writeFileSync(path.join(t, 'before'), A)
    const r = git(['merge-file', '-p', '-q', 'now', 'after', 'before'], t)
    if (r.error) throw new Stop('git is needed to keep later edits of the same file, and it was not found')
    return r.status === 0 ? r.stdout : null
  })
}
function textDiff(store, c) {
  if (c.what === 'not saved') return '  it changed, and the new content was not copied (see "unhappen status")\n'
  if ((c.before && c.before[0] === 'l') || (c.after && c.after[0] === 'l')) return `  link: ${clean(c.before?.[1] ?? 'none')} -> ${clean(c.after?.[1] ?? 'none')}\n`
  const A = c.before ? store.get(c.before[1]) : Buffer.alloc(0), B = c.after ? store.get(c.after[1]) : Buffer.alloc(0)
  if (!isText(A) || !isText(B)) return `  not text: ${size(A.length)} -> ${size(B.length)}\n`
  if (A.equals(B)) return `  permissions: ${c.before[2].toString(8)} -> ${c.after[2].toString(8)}\n`
  return inTemp(t => {
    fs.writeFileSync(path.join(t, 'a'), A); fs.writeFileSync(path.join(t, 'b'), B)
    const r = git(['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'a', 'b'], t)
    if (r.error) return '  (git was not found, so lines cannot be compared)\n'
    return r.stdout.toString().split('\n').filter(l => !/^(diff --git|index |--- |\+\+\+ |new file|deleted file)/.test(l)).map(l => l.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')).join('\n')
  })
}

// ---------- planning and writing ----------
// What must be written so that these changes are gone. Later changes stay.
function planTakeOut(store, changes, now, only) {
  const writes = [], clashes = []
  for (const c of changes) {
    if (!only(c.path)) continue
    const cur = now.files[c.path]
    if (same(cur, c.before)) continue
    if (unsaved(now, c.path)) { clashes.push([c.path, 'its present content could not be saved first']); continue }
    if (c.what !== 'not saved' && same(cur, c.after)) { writes.push({ path: c.path, to: c.before ?? null }); continue }
    if (c.before?.[0] === 'f' && c.after?.[0] === 'f' && cur?.[0] === 'f') {
      const m = takeOut(store, c.before, c.after, cur)
      if (m) { const h = sha(m); store.put(h, m, c.path); writes.push({ path: c.path, to: ['f', h, c.before[2] !== c.after[2] && cur[2] === c.after[2] ? c.before[2] : cur[2], m.length], merged: true }); continue }
    }
    clashes.push([c.path, c.what === 'not saved' ? 'the step left content that could not be saved' : !cur ? 'it was deleted later' : !c.before ? 'it was created by this step and edited later' : 'the same lines were edited later'])
  }
  return { writes, clashes }
}
const unsaved = (now, p) => !now.files[p] && now.skipped.some(([x]) => x === p || (x.endsWith('/') && p.startsWith(x)))
// Several steps: newest first, each on top of the result of the one before. Steps of other people stay.
function planSteps(store, steps, now, only) {
  const sofar = { files: bare(now.files), skipped: now.skipped }, clashes = new Map(), merged = new Set()
  for (const s of [...steps].reverse()) {
    const p = planTakeOut(store, s.changes, sofar, x => only(x) && !clashes.has(x))
    for (const w of p.writes) { if (w.to) sofar.files[w.path] = w.to; else delete sofar.files[w.path]; if (w.merged) merged.add(w.path) }
    for (const [f, why] of p.clashes) { clashes.set(f, why); if (now.files[f]) sofar.files[f] = now.files[f]; else delete sofar.files[f] }
  }
  const writes = compare(now, sofar).filter(c => !clashes.has(c.path) && c.what !== 'not saved').map(c => ({ path: c.path, to: c.after ?? null, merged: merged.has(c.path) }))
  return { writes, clashes: [...clashes] }
}
function planExact(a, now, only) {
  const writes = [], clashes = []
  for (const p of new Set([...Object.keys(a.files), ...Object.keys(now.files)])) {
    const x = a.files[p], cur = now.files[p]
    if (!only(p) || same(x, cur)) continue
    if (unsaved(now, p)) clashes.push([p, 'its present content could not be saved first'])
    else if (!x && unsaved(a, p)) { if (!a.skipped.some(([d]) => d.endsWith('/') && p.startsWith(d))) clashes.push([p, 'it was not copied at that moment']) }
    else writes.push({ path: p, to: x ?? null })
  }
  return { writes, clashes }
}

function insideReal(root, rel, leaving) {
  // Never write through a folder that has become a link to somewhere else.
  const parts = rel.split('/'); parts.pop()
  let p = root
  for (const x of parts) { p = path.join(p, x); const st = lstat(p); if (!st) return true; if (st.isSymbolicLink()) return leaving?.has(path.relative(root, p).split(path.sep).join('/')) ?? false }
  return true
}
function apply(store, writes, now, stamps) {
  const root = store.project
  // Read everything first, so a damaged copy stops us before the first change.
  const data = new Map(), leaving = new Set(writes.filter(w => !w.to).map(w => w.path)), inodes = new Set([...leaving].map(p => String(lstat(path.join(root, p))?.ino)))
  for (const w of writes) {
    if (path.isAbsolute(w.path) || w.path.split('/').includes('..')) throw new Stop(`unsafe path in the store: ${clean(w.path)}`)
    if (!insideReal(root, w.path, leaving)) throw new Stop(`${clean(w.path)} is now behind a link that leads elsewhere. Nothing was changed`)
    if (w.to?.[0] === 'f') data.set(w.path, store.get(w.to[1]))
    const p = path.join(root, w.path), st = lstat(p), cur = now.files[w.path]
    // On disks that ignore case, a.txt and A.txt are one file: fine when the plan removes the other name.
    if (st && !cur && !st.isDirectory() && !inodes.has(String(st.ino)) && insideReal(root, w.path)) throw new Stop(`${clean(w.path)} exists now but could not be saved first. Nothing was changed`)
    // What is about to be replaced must be readable in the store, or be saved again now.
    if (cur?.[0] === 'f') try { store.get(cur[1]) } catch {
      const b = fs.readFileSync(p)
      if (sha(b) !== cur[1]) throw new Stop(`${clean(w.path)} changed just now. Nothing was changed`)
      store.put(cur[1], b, w.path, true)
    }
  }
  const untouched = w => { const st = lstat(path.join(root, w.path)); return now.files[w.path] ? !!st && stampOf(st) === stamps[w.path] : !st || st.isDirectory() }
  const failed = []
  const tryIt = (w, fn) => { try { fn() } catch (e) { failed.push([w.path, e.code || e.message]) } }
  const order = [...writes].sort((x, y) => (x.to ? 1 : 0) - (y.to ? 1 : 0))
  for (const w of order) tryIt(w, () => {
    const p = path.join(root, w.path)
    if (!insideReal(root, w.path)) throw new Error('it is behind a link that leads elsewhere')
    if (!untouched(w)) throw new Error('somebody changed it a moment ago, so it was left alone')
    if (!w.to) {
      fs.rmSync(p, { force: true })
      for (let d = path.dirname(p); d !== root && d.startsWith(root + path.sep); d = path.dirname(d)) try { fs.rmdirSync(d) } catch { break }
      return
    }
    fs.mkdirSync(path.dirname(p), { recursive: true })
    if (lstat(p)?.isDirectory()) fs.rmdirSync(p) // only works when it is empty
    if (w.to[0] === 'l') { fs.rmSync(p, { force: true }); fs.symlinkSync(w.to[1], p); return }
    const tmp = path.join(path.dirname(p), `.unhappen-${process.pid}-${randomBytes(4).toString('hex')}`)
    try { fs.writeFileSync(tmp, data.get(w.path), { flag: 'wx' }); fs.chmodSync(tmp, w.to[2]); fs.renameSync(tmp, p) } catch (e) { fs.rmSync(tmp, { force: true }); throw e }
  })
  return failed
}

// ---------- the timeline ----------
export function timeline(store) {
  const steps = store.steps(), kept = new Set((() => { try { return fs.readdirSync(path.join(store.dir, 'trees')) } catch { return [] } })())
  const gone = goneAt(steps), ended = new Set(steps.flatMap(s => s.end ? [s.end] : []))
  return steps.map((s, i) => {
    // A step that went on is the agent's once we know that it really ran to an end. A refused one never does.
    if (s.kind === 'shared') { const ran = s.uses.find(u => ended.has(u.use)); s = ran ? { ...s, kind: 'tool', label: ran.label, session: ran.session ?? s.session } : { ...s, label: s.uses[0].label } }
    const late = s.maybe?.find(u => ended.has(u.use)); if (late) s = { ...s, kind: 'tool', label: late.label, session: late.session }
    const next = steps[i + 1]
    let changes = [], damaged = !kept.has(s.tree) || (!!next && !kept.has(next.tree))
    if (next && s.tree !== next.tree && !damaged) try { changes = store.changes(s.tree, next.tree) } catch { damaged = true }
    return { ...s, i, changes, damaged, gone: gone.has(s.n), last: !next }
  })
}
// Steps that were announced and have not ended. A turn or a session that is over has nothing running.
function openTools(steps) {
  const open = new Map(), old = Date.now() - 36e5
  for (const s of steps.slice(-400)) {
    if (s.end) open.delete(s.end)
    if (s.closes) for (const [u, o] of open) if (o.session === s.session && (s.closes === 'all' || (o.sub ?? '') === (s.sub ?? ''))) open.delete(u)
    if (s.kind === 'tool' && s.use && Date.parse(s.at) > old) open.set(s.use, s)
  }
  return [...open.values()].reverse()
}
// After an event, say who the next changes belong to.
const usesOf = open => open.map(o => ({ use: o.use, label: o.label, session: o.session }))
function goOn(store, tree, before = []) {
  const open = openTools(store.steps())
  if (open.length) return store.record('shared', open[0].label, { uses: usesOf(open), session: open[0].session }, tree)
  // A prompt closes what was announced. Should such a step report its end after all, what follows was its work.
  if (before.length) store.record('between', 'after prompt', { maybe: usesOf(before) }, tree)
}
// Which steps are undone, as it stood right before step n.
const goneAt = (steps, n = Infinity) => new Set([...steps].reverse().find(s => s.goneList && s.n < n)?.goneList ?? [])
const AGENT = new Set(['tool', 'watch'])
const nameOf = s => s.kind === 'shared' ? `not certain: “${s.label}”, or you` : s.kind === 'between' ? `${s.label === 'session start' ? 'before' : 'after'} the agent: you, or something in the background` : s.kind === 'prompt' ? `while your prompt was read: “${s.label}”` : s.kind === 'save' ? `after your save “${s.label}”` : s.label
const clock = t => { const d = new Date(t); const p = n => String(n).padStart(2, '0'); const day = d.toDateString() === new Date().toDateString() ? '' : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `; return `${day}${p(d.getHours())}:${p(d.getMinutes())}` }

function findProject(from = process.cwd()) {
  let d = fs.realpathSync(from)
  // Of several recorded folders above this one, the one that was worked in last.
  let best, at = ''
  for (let p = d; ; p = path.dirname(p)) { const s = new Store(p); if (s.exists()) { const t = s.steps().at(-1)?.at ?? ''; if (t > at) { best = p; at = t } } if (path.dirname(p) === p) break }
  if (best) return best
  for (let p = d; ; p = path.dirname(p)) { if (fs.existsSync(path.join(p, '.git'))) return p; if (path.dirname(p) === p) break }
  return d
}
function refuseBigPlaces(p) {
  const r = fs.realpathSync(p), home = fs.realpathSync(os.homedir())
  if (r === home || home.startsWith(r.endsWith(path.sep) ? r : r + path.sep) || r === path.parse(r).root) throw new Stop('this is your home folder or the whole disk, so nothing is copied. Open a project folder')
  if (HOME === r || r.startsWith(HOME + path.sep)) throw new Stop('this is the folder where Unhappen keeps its copies')
}
const pick = (steps, n) => { const s = steps.find(x => x.n === n); if (!s) throw new Stop(`there is no step ${n}. Run "unhappen list"`); return s }

function doUndo(store, o) {
  return store.lock(() => {
    if (!store.exists()) throw new Stop('nothing has been recorded for this folder yet')
    let only = matcher(store.project, o.paths)
    const steps = timeline(store), probe = store.scan(), now = store.tree(probe)
    // Undoing an undo is a redo.
    if (o.from !== undefined && o.to === undefined && !o.redo) { const k = pick(steps, o.from).kind; if (k === 'undo') o.redo = true; if (k === 'redo') throw new Stop(`step ${o.from} is a redo. Use "unhappen back ${o.from}", or undo the step it brought back`) }
    const l = steps.at(-1); if (l && !l.damaged && l.tree !== probe) l.changes = compare(store.tree(l.tree), now)
    const agent = s => AGENT.has(s.kind) && !s.gone && !s.damaged && s.changes.length
    const take = list => planSteps(store, list, now, only)
    const gone = goneAt(steps), title = s => `step ${s.n} (${clean(s.label, 60)})`
    let plan, label, kind = 'undo', after, redid, kept = []
    if (o.back !== undefined) {
      const s = pick(steps, o.back)
      plan = planExact(store.tree(s.tree), now, only); label = `back to before step ${s.n}`
      after = new Set([...goneAt(steps, s.n + 1), ...steps.filter(x => x.n >= s.n && AGENT.has(x.kind)).map(x => x.n)])
    } else if (o.redo) {
      const back = new Set(steps.flatMap(s => s.redid ?? []))
      const s = o.from !== undefined ? pick(steps, o.from) : [...steps].reverse().find(x => x.kind === 'undo' && !back.has(x.n) && x.changes.length)
      if (!s || s.kind !== 'undo') throw new Stop(o.from !== undefined ? `step ${o.from} is not an undo` : 'there is no undo to take back')
      kind = 'redo'; label = `redo, takes back step ${s.n} (${clean(s.label, 60)})`; redid = [s.n]
      // Only what the undo wrote. Other files may have changed in the same moment.
      const wrote = steps[s.i + 1]?.wrote; if (wrote) { const w = new Set(wrote), all = only; only = p => w.has(p) && all(p) }
      plan = take([s])
      const was = goneAt(steps, s.n), became = new Set(steps[s.i + 1]?.goneList ?? was)
      after = new Set([...gone].filter(n => was.has(n) || !became.has(n))); for (const n of was) if (!became.has(n)) after.add(n)
    } else {
      let list
      if (o.from !== undefined) {
        const first = pick(steps, o.from), last = pick(steps, o.to ?? o.from)
        if (last.i < first.i) throw new Stop('the range runs backwards')
        const range = steps.slice(first.i, last.i + 1)
        if (range.some(s => s.damaged)) throw new Stop('the record of this step is damaged')
        list = first === last ? [first] : range.filter(agent)
        if (first !== last) kept = range.filter(s => !AGENT.has(s.kind) && s.changes.length && !['undo', 'redo'].includes(s.kind)).map(s => s.n)
        label = first === last ? `undo ${title(first)}` : `undo steps ${first.n} to ${last.n}`
        plan = take(list)
      } else {
        // The newest step of the agent that still has an effect. Steps whose result is already gone are passed over.
        for (const s of [...steps].reverse()) {
          if (!agent(s) || !s.changes.some(c => only(c.path))) continue
          const turn = !o.turn ? [s] : (() => {
            const mine = x => x.session === s.session
            let a = s.i, z = s.i
            while (a > 0 && !(steps[a].kind === 'prompt' && mine(steps[a]))) a--
            while (steps[z + 1] && !(steps[z + 1].kind === 'prompt' && mine(steps[z + 1]))) z++
            return steps.slice(a, z + 1).filter(x => mine(x) && agent(x))
          })()
          const p = take(turn)
          if (!p.writes.length && !p.clashes.length) continue
          list = turn; plan = p; label = turn.length === 1 ? `undo ${title(s)}` : `undo ${plural(turn.length, 'step')} of the last turn, ${turn[0].n} to ${turn.at(-1).n}`
          break
        }
        const unsure = steps.filter(s => s.kind === 'shared' && !s.gone && s.changes.some(c => only(c.path)) && (!list || s.n > list[0].n))
        if (!plan) throw new Stop(unsure.length ? `step ${unsure.at(-1).n} may be the agent's work or yours. "unhappen show ${unsure.at(-1).n}" shows it, "unhappen undo ${unsure.at(-1).n}" takes it out` : steps.some(s => s.damaged) ? 'no readable step of the agent is left to undo here. Some records are damaged, see "unhappen list"' : 'no step of the agent is left to undo here')
        kept = unsure.map(s => s.n)
      }
      after = new Set([...gone, ...list.filter(s => AGENT.has(s.kind) || s.kind === 'shared').map(s => s.n)])
    }
    if (o.paths.length) label += ` (only ${o.paths.map(p => clean(p, 40)).join(', ')})`
    const result = { label, writes: plan.writes, clashes: plan.clashes, failed: [], dry: !!o.dry, now, kept }
    if (plan.clashes.length && !o.skip) return { ...result, stopped: true }
    if (o.dry || !plan.writes.length) return result
    // The present state becomes a step first: that is what makes every undo reversible.
    const rec = store.record(kind, label), latest = store.tree(rec.tree)
    const steady = plan.writes.filter(w => same(now.files[w.path], latest.files[w.path]) && !unsaved(latest, w.path))
    const moved = plan.writes.filter(w => !steady.includes(w)).map(w => [w.path, 'somebody changed it a moment ago, so it was left alone'])
    result.failed = [...moved, ...apply(store, steady, latest, store.stamps)]
    const bad = new Set(result.failed.map(([p]) => p))
    result.writes = plan.writes.filter(w => !bad.has(w.path))
    const whole = !o.paths.length && !plan.clashes.length && !result.failed.length
    store.record('between', 'after ' + label, { wrote: result.writes.map(w => w.path), goneList: [...(whole ? after : gone)], ...(whole && redid ? { redid } : {}) })
    goOn(store, store.steps().at(-1).tree)
    result.step = rec.n
    return result
  })
}
function matcher(root, paths) {
  if (!paths.length) return () => true
  const rel = paths.map(p => { const abs = path.resolve(p), base = fs.realpathSync(process.cwd()); const r = path.relative(root, abs.startsWith(process.cwd()) ? path.join(base, path.relative(process.cwd(), abs)) : abs).split(path.sep).join('/'); if (r.startsWith('..')) throw new Stop(`${clean(p)} is outside the project`); return r })
  const n = rel.map(r => r.normalize('NFC'))
  return p => { const q = p.normalize('NFC'); return n.some(r => r === '' || q === r || q.startsWith(r + '/')) }
}

// ---------- the hook ----------
function describe(tool, input = {}) {
  const rel = p => String(p ?? '').split(/[\\/]/).slice(-2).join('/')
  if (tool === 'Bash' || tool === 'PowerShell' || tool === 'Monitor') return input.command ?? tool
  if (input.file_path || input.notebook_path) return `${tool} ${rel(input.file_path || input.notebook_path)}`
  return tool.replace(/^mcp__/, '').replace(/__/g, ' ')
}
function hook() {
  // A safety net must never stand in the way: whatever goes wrong, the agent continues and the person is told.
  let msg
  try {
    const j = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'), ev = j.hook_event_name
    const root = process.env.CLAUDE_PROJECT_DIR || j.cwd || process.cwd(), roots = [root]
    // An agent that works in a second repository, such as a worktree: cover that one too.
    if (j.cwd && path.relative(root, j.cwd).startsWith('..')) try { const other = findProject(j.cwd); if (fs.existsSync(path.join(other, '.git'))) { refuseBigPlaces(other); roots.push(other) } } catch {}
    if (ev === 'SessionStart') dropExpired()
    const notes = ev === 'SessionStart' ? [...badSettings] : []
    for (const r of roots) try {
      refuseBigPlaces(r)
      const store = new Store(r), sub = j.agent_id ? { sub: String(j.agent_id) } : {}, who = { session: j.session_id, ...sub, ...(j.agent_type ? { agent: clean(j.agent_type, 40) } : {}) }
      store.telling = true
      if (ev === 'SessionStart' && !store.exists()) { const old = movedFrom(store); if (old) notes.push(`this folder was recorded as ${old} before. "unhappen relink '${old}'" takes the record along`) }
      store.lock(() => {
        if (ev === 'PreToolUse') store.record('tool', describe(j.tool_name || 'tool', j.tool_input), { tool: j.tool_name, use: j.tool_use_id, ...who })
        else {
          const [kind, label, extra] = ev === 'UserPromptSubmit' ? ['prompt', j.prompt || 'prompt', { closes: 'own' }]
            : ev === 'SessionStart' ? ['between', 'session start', j.source === 'compact' ? {} : { closes: 'all' }]
            : ev === 'SessionEnd' ? ['between', 'end of session', { closes: 'all' }]
            : /^PostToolUse/.test(ev) ? ['between', 'after step', { end: j.tool_use_id }]
            : ['between', 'end of turn', { closes: 'own' }]
          const before = ev === 'UserPromptSubmit' ? openTools(store.steps()).filter(x => x.session === who.session && (x.sub ?? '') === (who.sub ?? '')) : []
          const s = store.record(kind, label, { ...extra, ...who })
          goOn(store, s.tree, before)
        }
        const last = store.steps().at(-1).n
        if (ev === 'SessionStart' || last % 40 < 2) { const p = store.prune(); if (p.cut) notes.push(`the copies grew past the limit, so the ${p.cut} oldest steps were dropped`) }
      })
      const u = store.uncovered, n = ev === 'SessionStart' ? u.all : u.fresh.length
      if (n) notes.push(`${plural(n, 'file or folder')} here ${n === 1 ? 'has' : 'have'} no copy, such as ${clean(u.fresh[0] ?? u.example, 80)}. "unhappen status" says why`)
    } catch (e) { notes.push(`${ev === 'SessionStart' ? 'not protecting this folder' : 'could not copy the files at this step'}: ${e.message}`) }
    if (notes.length) msg = 'Unhappen: ' + notes.join('. Also: ')
  } catch (e) { msg = `Unhappen could not read the hook input: ${e.message}` }
  if (msg) process.stdout.write(JSON.stringify({ systemMessage: clean(msg, 300) }))
}

// Projects that are no longer opened would keep their copies for ever.
function dropExpired() {
  let list = []; try { list = fs.readdirSync(HOME) } catch { return }
  for (const d of list) try {
    const dir = path.join(HOME, d), log = path.join(dir, 'steps.jsonl')
    if (!/-[0-9a-f]{12}$/.test(d) || !fs.existsSync(path.join(dir, 'project.json')) || !(Date.now() - fs.statSync(log).mtimeMs > (KEEP_DAYS + 1) * 864e5)) continue
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {}
}
const records = () => { try { return fs.readdirSync(HOME).map(d => path.join(HOME, d)).map(dir => ({ dir, ...readJson(path.join(dir, 'project.json'), {}) })).filter(r => r.project) } catch { return [] } }
// A folder keeps its inode when it is moved on the same disk.
const movedFrom = store => { const ino = String(lstat(store.project)?.ino); return records().find(r => r.ino === ino && r.project !== store.project && !fs.existsSync(r.project))?.project }
function relink(store, from, sure) {
  const old = path.resolve(from), rec = records().find(r => r.project === old)
  if (!rec) throw new Stop(`nothing is recorded for ${old}`)
  if (fs.existsSync(old)) throw new Stop(`${old} still exists, so its record stays with it`)
  if (rec.ino !== String(lstat(store.project)?.ino) && !sure) throw new Stop(`${store.project} does not look like the folder that was ${old}. Run this inside the moved folder. If it came from another disk or is a copy, add --yes`)
  store.lock(() => {
    // Old copies and lists first, then one log with the old steps in front, written in one move.
    for (const kind of ['trees', 'files', 'changes']) if (fs.existsSync(path.join(rec.dir, kind))) for (const e of fs.readdirSync(path.join(rec.dir, kind), { recursive: true })) {
      const a = path.join(rec.dir, kind, e), b = path.join(store.dir, kind, e)
      if (fs.statSync(a).isDirectory()) { fs.mkdirSync(b, { recursive: true, mode: 0o700 }); continue }
      fs.mkdirSync(path.dirname(b), { recursive: true, mode: 0o700 }); if (!fs.existsSync(b)) fs.copyFileSync(a, b)
    }
    const before = Object.assign(Object.create(Store.prototype), { logFile: path.join(rec.dir, 'steps.jsonl') }).steps(), add = before.at(-1)?.n ?? 0, up = l => l?.map(n => n + add), gone = [...goneAt(before)]
    const mine = store.steps().map(s => ({ ...s, n: s.n + add, ...(s.goneList ? { goneList: [...gone, ...up(s.goneList)] } : {}), ...(s.redid ? { redid: up(s.redid) } : {}) }))
    writeAtomic(store.logFile, [...before, ...mine].map(s => JSON.stringify(s) + '\n').join(''))
    store.record('between', 'after relink') // from now on this folder is the one that was worked in last
  })
  fs.rmSync(rec.dir, { recursive: true, force: true })
}

// ---------- the page ----------
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
function page(store) {
  const items = timeline(store).filter(s => s.changes.length || s.kind === 'prompt').reverse()
  const row = s => {
    const files = s.changes.slice(0, 60).map(c => {
      let d = ''; try { d = textDiff(store, c) } catch (e) { d = e.message }
      const lines = d.split('\n').slice(0, 120).map(l => `<span class="${l[0] === '+' ? 'a' : l[0] === '-' ? 'd' : l[0] === '@' ? 'h' : ''}">${esc(l) || ' '}</span>`).join('')
      return `<details><summary><b class="${c.what}">${c.what}</b> ${esc(clean(c.path, 200))}</summary><pre>${lines}</pre></details>`
    }).join('')
    if (s.kind === 'prompt' && !s.changes.length) return `<h2>${esc(s.label)}</h2>`
    return `<section class="${s.kind}${s.gone ? ' gone' : ''}"><header><i>${s.n}</i><div><code>${esc(nameOf(s))}</code><small>${clock(s.at)} · ${esc(count(s.changes))}${s.gone ? ' · undone' : ''}</small></div>${AGENT.has(s.kind) && !s.gone ? `<kbd>unhappen undo ${s.n}</kbd>` : ''}</header>${files}${s.changes.length > 60 ? `<p>and ${s.changes.length - 60} more</p>` : ''}</section>`
  }
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(path.basename(store.project))} · Unhappen</title><style>
:root{--bg:#f4f2ec;--card:#fff;--ink:#14150f;--soft:#3f3e3c;--line:#e2e0da}@media(prefers-color-scheme:dark){:root{--bg:#14150f;--card:#14150f;--ink:#f4f2ec;--soft:#b9b4ab;--line:#3f3e3c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}main{max-width:860px;margin:auto;padding:56px 20px}h1{font-size:34px;line-height:1.15;margin:0 0 8px;letter-spacing:-.02em}h1+p{color:var(--soft);margin:0 0 40px}h2{font-size:18px;margin:36px 0 12px;overflow-wrap:anywhere}
section{background:var(--card);border:1px solid var(--line);border-radius:8px;margin:0 0 10px;padding:14px 16px}section.between,section.undo,section.redo{background:none;border-style:dashed}header{display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap}header>div{flex:1;min-width:200px}i{font:600 14px ui-monospace,monospace;min-width:28px;color:var(--soft);padding-top:2px}code{font:14px/1.5 ui-monospace,Menlo,monospace;overflow-wrap:anywhere;display:block}small{color:var(--soft)}kbd{font:13px ui-monospace,Menlo,monospace;border:1px solid var(--line);border-radius:6px;padding:4px 8px;user-select:all}.gone code{text-decoration:line-through;opacity:.6}
details{margin:8px 0 0 42px;font-size:14px}summary{cursor:pointer;overflow-wrap:anywhere}b{font-weight:600}b.deleted,b.created{padding:1px 6px;border-radius:4px}b.deleted{background:#6b3fd4;color:#fff}b.created{background:#c9f24d;color:#14150f}pre span{padding-left:10px;border-left:4px solid transparent}pre .a{border-color:#c9f24d}pre .d{border-color:#6b3fd4;color:var(--soft)}.h{color:var(--soft)}pre{overflow:auto;border:1px solid var(--line);border-radius:6px;padding:10px;font:12.5px/1.5 ui-monospace,Menlo,monospace}pre span{display:block}@media(max-width:560px){details{margin-left:0}}</style>
<main><h1>${esc(path.basename(store.project))}</h1><p>Every step that changed a file, newest first. Written ${clock(Date.now())}.</p>${items.map(row).join('') || '<p>No step has changed a file yet.</p>'}</main></html>`
}

// ---------- the command line ----------
const HELP = `unhappen: take back what a coding agent did to your files

  unhappen list [--all]          the steps that changed files, newest last
  unhappen show <n> [path...]    what step n changed, line by line
  unhappen undo                  take out the agent's last step
  unhappen undo <n> [path...]    take out step n only, keep everything after it
  unhappen undo <n>..<m>         take out several steps in a row
  unhappen undo --turn           take out everything since your last prompt that changed files
  unhappen back <n> [path...]    put the files back exactly as they were before step n
  unhappen redo                  take back the last undo
  unhappen history <path>        every step that touched one file
  unhappen view [--open]         the timeline as a page in your browser
  unhappen relink <old folder>   the project was moved: take its record along
  unhappen save [label]          keep a copy now
  unhappen run -- <command>      keep copies while any other agent or script runs
  unhappen status                what is covered here and what is not
  unhappen clean [--days n]      drop old copies    unhappen forget --yes   drop all copies of this project

  --dry-run  show what would be written      --skip-clashes  do the rest, leave the files that are in the way
  --project <folder>                         --json

Every undo saves the present state first, so an undo can be undone.
Exit codes: 0 done, 1 nothing was changed because later edits are in the way, 2 could not run.`

function parse(argv) {
  const o = { _: [], paths: [] }
  const cut = argv.indexOf('--'), rest = cut >= 0 ? argv.slice(cut + 1) : []
  const list = cut >= 0 ? argv.slice(0, cut) : argv
  const flags = { '--all': 'all', '--json': 'json', '--dry-run': 'dry', '--turn': 'turn', '--skip-clashes': 'skip', '--open': 'open', '--yes': 'yes', '--help': 'help', '-h': 'help' }
  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (flags[a]) o[flags[a]] = true
    else if (a === '--days' || a === '--project') { if (list[i + 1] === undefined) throw new Stop(`${a} needs a value`); o[a.slice(2)] = list[++i] }
    else if (a.startsWith('-')) throw new Stop(`unknown option ${a}`)
    else o._.push(a)
  }
  o.rest = rest
  return o
}
const num = s => { if (!/^\d+$/.test(s ?? '')) throw new Stop(`"${clean(s ?? '')}" is not a step number. Run "unhappen list"`); return Number(s) }

export function main(argv) {
  if (argv[0] === 'hook') return hook()
  const o = parse(argv), cmd = o._.shift()
  if (!cmd || o.help || cmd === 'help') { console.log(HELP); return }
  const store = new Store(o.project ? path.resolve(o.project) : cmd === 'relink' ? process.cwd() : findProject())
  const out = (data, text) => console.log(o.json ? JSON.stringify(data, null, 2) : text)
  const brief = s => ({ step: s.n, at: s.at, kind: s.kind, label: s.label, undone: s.gone, changes: s.changes.map(c => ({ path: c.path, what: c.what })) })
  // The newest step has no "after" yet: compare it with the files as they are.
  const live = () => store.lock(() => { const t = timeline(store); const l = t.at(-1); if (l && !l.damaged) l.changes = compare(store.tree(l.tree), store.tree(store.scan())); return t })
  const need = () => { if (!store.exists()) throw new Stop(`nothing has been recorded for ${store.project} yet. If the folder was moved: unhappen relink <old folder>`) }

  if (cmd === 'list' || cmd === 'history') {
    need()
    let t = live()
    if (cmd === 'history') { const m = matcher(store.project, o._.length ? o._ : (() => { throw new Stop('which file?') })()); t = t.map(s => ({ ...s, changes: s.changes.filter(c => m(c.path)) })).filter(s => s.changes.length) }
    else if (!o.all) t = t.filter(s => s.changes.length || s.damaged)
    const shown = o.all || cmd === 'history' ? t : t.slice(-30)
    const w = Math.max(...shown.map(s => String(s.n).length), 1)
    return out(shown.map(brief), shown.length ? shown.map(s => { const pre = `${String(s.n).padStart(w)}  ${clock(s.at)}  `; const some = s.changes.slice(0, 3).map(c => clean(c.path, 60)).join(', ') + (s.changes.length > 3 ? ` and ${s.changes.length - 3} more` : ''); return `${pre}${s.gone ? '(undone) ' : ''}${s.damaged ? '(record damaged) ' : ''}${clean(nameOf(s), 90)}\n${' '.repeat(w + 2)}       ${count(s.changes) || 'no file changed'}${some ? '   ' + some : ''}` }).join('\n') + (t.length > shown.length ? `\n(${t.length - shown.length} older steps, use --all)` : '') : 'No step has changed a file yet.')
  }
  if (cmd === 'show') {
    need()
    const s = pick(live(), num(o._.shift())), m = matcher(store.project, o._), c = s.changes.filter(x => m(x.path))
    return out({ ...brief(s), changes: c.map(x => ({ path: x.path, what: x.what, diff: textDiff(store, x) })) }, `Step ${s.n}, ${clock(s.at)}: ${clean(nameOf(s))}\n` + (c.map(x => `\n${x.what} ${clean(x.path, 300)}\n${textDiff(store, x)}`).join('') || 'No file changed.'))
  }
  if (cmd === 'undo' || cmd === 'back' || cmd === 'redo') {
    need(); refuseBigPlaces(store.project)
    const a = { dry: o.dry, skip: o.skip, turn: o.turn, paths: [] }
    if (cmd === 'back') a.back = num(o._.shift())
    else if (cmd === 'redo') { a.redo = true; if (o._.length) a.from = num(o._.shift()) }
    else if (/^\d+(\.\.\d+)?$/.test(o._[0] ?? '')) { const [f, t] = o._.shift().split('..'); a.from = Number(f); if (t) a.to = Number(t) }
    a.paths = [...o._, ...o.rest]
    if (store.project !== fs.realpathSync(process.cwd()) && !o.json) console.log(`Project: ${store.project}`)
    const r = doUndo(store, a)
    const lines = r.writes.map(w => `  ${!w.to ? 'removed ' : !r.now.files[w.path] ? 'restored' : w.merged ? 'taken out, later edits kept' : 'put back'}  ${clean(w.path, 300)}`)
    const say = lines.length > 25 ? [...lines.slice(0, 25), `  and ${lines.length - 25} more`] : lines
    const text = r.stopped ? `Nothing was changed, because of:\n${r.clashes.map(([p, w]) => `  ${clean(p, 300)}: ${w}`).join('\n')}\nUse --skip-clashes to do the rest, or "unhappen back <n>" to return to an exact moment.`
      : !r.writes.length ? !r.failed.length ? `Nothing to do: ${r.clashes.length ? 'only files with later edits are left' : a.paths.length ? 'this step did not change that path, or it is already like that' : 'the files are already like that'}.` : `Nothing was changed:\n${r.failed.map(([p, w]) => `  ${clean(p, 300)}: ${w}`).join('\n')}`
      : `${r.dry ? 'Would ' : ''}${r.label}: ${plural(r.writes.length, 'file')}\n${say.join('\n')}${r.clashes.length ? `\nLeft as they are:\n${r.clashes.map(([p, w]) => `  ${clean(p, 300)}: ${w}`).join('\n')}` : ''}${r.failed.length ? `\nNOT DONE:\n${r.failed.map(([p, w]) => `  ${clean(p, 300)}: ${w}`).join('\n')}` : ''}${r.kept?.length ? `\nNot certainly the agent's, so kept: step ${r.kept.join(', ')}` : ''}${r.dry ? '' : `\nChanged your mind? ${cmd === 'redo' ? `unhappen back ${r.step}` : 'unhappen redo'}`}`
    out({ action: r.label, dryRun: r.dry, stopped: !!r.stopped, step: r.step, files: r.writes.map(w => ({ path: w.path, result: w.to ? (w.merged ? 'merged' : 'restored') : 'removed' })), clashes: r.clashes, failed: r.failed }, text)
    process.exitCode = r.failed.length ? 2 : r.stopped ? 1 : 0
    return
  }
  if (cmd === 'relink') { if (!o._[0]) throw new Stop('usage: unhappen relink <old folder>'); relink(store, o._[0], o.yes); return out({ project: store.project }, `The record now belongs to ${store.project}.`) }
  if (cmd === 'save') { refuseBigPlaces(store.project); const s = store.lock(() => { const x = store.record('save', o._.join(' ') || 'saved by hand'); goOn(store, x.tree); return x }); return out({ step: s.n }, `Saved as step ${s.n}.`) }
  if (cmd === 'status') {
    refuseBigPlaces(store.project)
    const t = store.lock(() => store.tree(store.scan())), why = {}
    for (const [p, w] of t.skipped) (why[w] ??= []).push(p)
    let used = store.listBytes(); for (const [, s] of store.blobs()) used += s
    const steps = store.steps()
    return out({ project: store.project, files: Object.keys(t.files).length, steps: steps.length, storeBytes: used, store: store.dir, skipped: t.skipped }, `${store.project}\n  covered: ${plural(Object.keys(t.files).length, 'file')}, ${plural(steps.length, 'step')} kept, ${size(used)} in ${store.dir}\n${Object.entries(why).map(([w, p]) => `  NOT covered, ${w}: ${p.slice(0, 6).map(x => clean(x, 80)).join(', ')}${p.length > 6 ? ` and ${p.length - 6} more` : ''}`).join('\n')}\n  never covered: files outside this folder, empty folders, git history, databases on a server, anything sent over the network`)
  }
  if (cmd === 'view') {
    need(); live()
    const f = path.join(store.dir, 'timeline.html'); writeAtomic(f, page(store))
    if (o.open) spawn(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [f], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
    return out({ file: f }, f)
  }
  if (cmd === 'clean') { need(); const d = o.days === undefined ? KEEP_DAYS : Number(o.days); if (!(d >= 0)) throw new Stop('--days needs a number'); const r = store.lock(() => store.prune({ days: d })); return out(r, `Dropped ${plural(r.steps, 'old step')}, ${size(r.bytes)} freed.`) }
  if (cmd === 'forget') { need(); if (!o.project && store.project !== fs.realpathSync(process.cwd())) throw new Stop(`the record belongs to ${store.project}. Run it there, or name it with --project`); if (!o.yes) throw new Stop(`this deletes every copy of ${store.project} and cannot be undone. Add --yes`); fs.rmSync(store.dir, { recursive: true, force: true }); return out({ forgotten: store.project }, 'All copies of this project are deleted. Your project files were not touched.') }
  if (cmd === 'run') {
    if (!o.rest.length) throw new Stop('usage: unhappen run -- <command>')
    refuseBigPlaces(store.project)
    const label = o.rest.join(' '), who = { session: 'run-' + randomBytes(6).toString('hex') }
    store.lock(() => store.record('watch', label, who))
    const look = () => { try { store.lock(() => { const last = store.steps().at(-1); const tree = store.scan(); if (tree !== last?.tree) { const s = store.record('watch', label, who, tree); if (s.n % 40 === 0) store.prune() } }) } catch (e) { if (!warned) console.error(`unhappen: no copy at this moment: ${e.message}`); warned = true } }
    let warned = false
    if (store.uncovered.all) console.error(`unhappen: ${plural(store.uncovered.all, 'file or folder')} without a copy, see "unhappen status"`)
    const child = spawn(o.rest[0], o.rest.slice(1), { stdio: 'inherit', cwd: process.cwd() })
    const timer = setInterval(look, Number(process.env.UNHAPPEN_EVERY_MS || 3000))
    process.on('SIGINT', () => {}); process.on('SIGTERM', () => child.kill('SIGTERM'))
    child.on('error', e => { clearInterval(timer); console.error(`unhappen: could not start ${clean(o.rest[0])}: ${e.code}`); process.exitCode = 2 })
    child.on('exit', (code, sig) => { clearInterval(timer); try { store.lock(() => { store.record('between', 'end of run', who); store.prune() }) } catch (e) { console.error('unhappen: ' + e.message) } process.exitCode = sig ? 1 : code })
    return
  }
  throw new Stop(`unknown command "${clean(cmd)}". Run "unhappen --help"`)
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)) } catch (e) { console.error('unhappen: ' + (e instanceof Stop ? e.message : e.stack)); process.exitCode = 2 }
}

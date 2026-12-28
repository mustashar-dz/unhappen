import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync, spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '../cli/unhappen.mjs')
function shop(env = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unhappen-test-'))), dir = path.join(base, 'shop')
  fs.mkdirSync(dir)
  const E = { ...process.env, UNHAPPEN_HOME: path.join(base, 'store'), ...env }
  delete E.CLAUDE_PROJECT_DIR
  const s = {
    dir, base, E, at: f => path.join(dir, f),
    write(f, t) { fs.mkdirSync(path.dirname(s.at(f)), { recursive: true }); fs.writeFileSync(s.at(f), t) },
    read: f => fs.readFileSync(s.at(f), 'utf8'), has: f => fs.existsSync(s.at(f)),
    run: (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: dir, env: E, encoding: 'utf8' }),
    json: (...a) => JSON.parse(s.run(...a, '--json').stdout),
    hook(event, extra = {}) { const r = spawnSync(process.execPath, [BIN, 'hook'], { cwd: dir, env: E, encoding: 'utf8', input: JSON.stringify({ hook_event_name: event, cwd: dir, session_id: 's', ...extra }) }); assert.equal(r.status, 0, r.stderr); return r.stdout },
    prompt: t => s.hook('UserPromptSubmit', { prompt: t }),
    use: 0,
    tool(name, input, fn, who = {}) { const id = 'use' + ++s.use, o = { tool_name: name, tool_input: input, tool_use_id: id, ...who }; s.hook('PreToolUse', o); fn(); s.hook('PostToolUse', o) },
    bash(command, who) { s.tool('Bash', { command }, () => execFileSync('sh', ['-c', command], { cwd: dir }), who) },
    edit(f, t, who) { s.tool('Edit', { file_path: s.at(f) }, () => s.write(f, t), who) },
    stop: () => s.hook('Stop'), end: () => fs.rmSync(base, { recursive: true, force: true })
  }
  return s
}
const withShop = (name, fn, env) => test(name, () => { const s = shop(env); try { return fn(s) } finally { s.end() } })
const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'

withShop('a folder deleted by a shell command comes back, ignored files included', s => {
  s.write('.gitignore', '.env\nuploads/\n'); s.write('.env', 'KEY=1\n'); s.write('uploads/a b.bin', Buffer.from([0, 1, 2, 255])); s.write('src/x.js', 'x\n'); fs.chmodSync(s.at('src/x.js'), 0o755)
  s.prompt('tidy up'); s.bash('rm -rf uploads .env src'); s.stop()
  assert.equal(s.has('.env'), false)
  const r = s.run('undo'); assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(s.read('.env'), 'KEY=1\n'); assert.deepEqual([...fs.readFileSync(s.at('uploads/a b.bin'))], [0, 1, 2, 255])
  assert.equal(fs.statSync(s.at('src/x.js')).mode & 0o777, 0o755)
})
withShop('one step is taken out and later work in the same file stays', s => {
  s.write('app.js', LINES); s.prompt('two things')
  s.edit('app.js', LINES.replace('line 2\n', 'BAD\n')); s.edit('app.js', s.read('app.js').replace('line 18', 'GOOD')); s.stop()
  s.write('app.js', s.read('app.js').replace('line 10', 'MINE'))
  const bad = s.json('list')[0].step
  assert.equal(s.run('undo', String(bad)).status, 0)
  assert.equal(s.read('app.js'), LINES.replace('line 18', 'GOOD').replace('line 10', 'MINE'))
})
withShop('when the same lines were edited later nothing at all is changed', s => {
  s.write('a.js', LINES); s.write('b.js', 'b\n'); s.prompt('x'); s.bash("sed -i.bak 's/line 5$/agent/' a.js && rm a.js.bak b.js"); s.stop()
  s.write('a.js', s.read('a.js').replace('agent', 'mine'))
  const r = s.run('undo'); assert.equal(r.status, 1, r.stdout); assert.equal(s.has('b.js'), false); assert.match(s.read('a.js'), /mine/)
  assert.equal(s.run('undo', '--skip-clashes').status, 0); assert.equal(s.has('b.js'), true); assert.match(s.read('a.js'), /mine/)
})
withShop('undo, undo, redo, redo walks both ways', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.edit('b', 'new\n'); s.stop()
  s.run('undo'); assert.equal(s.has('b'), false); assert.equal(s.read('a'), '2\n')
  s.run('undo'); assert.equal(s.read('a'), '1\n')
  assert.equal(s.run('undo').status, 2)
  s.run('redo'); assert.equal(s.read('a'), '2\n'); assert.equal(s.has('b'), false)
  s.run('redo'); assert.equal(s.read('b'), 'new\n')
  s.run('undo'); assert.equal(s.has('b'), false); assert.equal(s.read('a'), '2\n')
})
withShop('undo without a number never touches your own edits', s => {
  s.write('a', '1\n'); s.prompt('x'); s.stop(); s.write('mine', 'mine\n'); s.prompt('y'); s.stop()
  assert.equal(s.run('undo').status, 2); assert.equal(s.has('mine'), true)
})
withShop('--turn takes out the whole turn', s => {
  s.write('a', '1\n'); s.prompt('first'); s.edit('keep', 'k\n'); s.stop(); s.prompt('second'); s.edit('a', '2\n'); s.edit('b', 'b\n'); s.edit('a', '3\n'); s.stop()
  assert.equal(s.run('undo', '--turn').status, 0); assert.equal(s.read('a'), '1\n'); assert.equal(s.has('b'), false); assert.equal(s.has('keep'), true)
})
withShop('back returns to the exact moment, and redo returns from it', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.edit('c/d/e', 'e\n'); s.stop(); s.write('mine', 'm\n')
  const first = s.json('list')[0].step
  assert.equal(s.run('back', String(first)).status, 0); assert.equal(s.read('a'), '1\n'); assert.equal(s.has('c'), false); assert.equal(s.has('mine'), false)
  assert.equal(s.run('redo').status, 0); assert.equal(s.read('mine'), 'm\n'); assert.equal(s.read('c/d/e'), 'e\n'); assert.equal(s.read('a'), '2\n')
})
withShop('undo of one path leaves the other files of the step', s => {
  s.write('a', '1\n'); s.write('b', '1\n'); s.prompt('x'); s.bash('echo 2 > a; echo 2 > b'); s.stop()
  const n = s.json('list')[0].step
  s.run('undo', String(n), 'a'); assert.equal(s.read('a'), '1\n'); assert.equal(s.read('b'), '2\n')
  assert.equal(s.json('list')[0].undone, false)
})
withShop('nothing is written through a folder that became a link', s => {
  s.write('d/f', 'mine\n'); s.write('../outside/f', 'theirs\n'); s.prompt('x'); s.bash('rm -rf d && ln -s ../outside d'); s.stop()
  s.run('undo', '--skip-clashes')
  assert.equal(fs.readFileSync(path.join(s.base, 'outside/f'), 'utf8'), 'theirs\n')
})
withShop('links come back as links', s => {
  s.write('real', 'r\n'); fs.symlinkSync('real', s.at('link')); s.prompt('x'); s.bash('rm link && echo no > link'); s.stop()
  assert.equal(s.run('undo').status, 0); assert.equal(fs.readlinkSync(s.at('link')), 'real'); assert.equal(s.read('real'), 'r\n')
})
withShop('files that were too large to copy are reported and never deleted or called deleted', s => {
  s.write('a', '1\n'); s.write('big', Buffer.alloc(1.5 * 1024 * 1024)); s.prompt('x'); s.edit('a', '2\n'); s.stop()
  const list = s.json('list'); assert.deepEqual(list.flatMap(x => x.changes.map(c => c.path)), ['a'])
  assert.match(s.run('status').stdout, /NOT covered, larger than 1.0 MB: big/)
  s.run('back', String(list[0].step)); assert.equal(s.has('big'), true)
}, { UNHAPPEN_MAX_FILE_MB: '1' })
withShop('a file that grew past the limit is not overwritten', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.stop(); s.write('a', Buffer.alloc(1.5 * 1024 * 1024, 65))
  assert.notEqual(s.run('undo').status, 0); assert.equal(fs.statSync(s.at('a')).size, 1.5 * 1024 * 1024)
}, { UNHAPPEN_MAX_FILE_MB: '1' })
withShop('same size edits in the same instant are noticed', s => {
  s.write('a', 'aaa'); s.prompt('x'); for (const t of ['bbb', 'ccc', 'ddd']) s.edit('a', t); s.stop()
  assert.equal(s.json('list').length, 3); s.run('undo'); assert.equal(s.read('a'), 'ccc')
})
withShop('a git repository inside the project is covered, and .git is never touched', s => {
  s.write('.git/HEAD', 'ref: refs/heads/main\n'); s.write('lib/.git/HEAD', 'x\n'); s.write('lib/code.js', 'c\n'); s.prompt('x'); s.bash('rm lib/code.js && echo changed > .git/HEAD'); s.stop()
  assert.equal(s.run('undo').status, 0); assert.equal(s.read('lib/code.js'), 'c\n'); assert.equal(s.read('.git/HEAD'), 'changed\n')
})
withShop('.unhappenignore is respected', s => {
  s.write('.unhappenignore', 'data/\n*.log\n'); s.write('data/x', '1'); s.write('a.log', '1'); s.write('b', '1'); s.run('save')
  assert.equal(s.json('status').files, 2)
})
withShop('the hook never fails and says when it cannot protect', s => {
  const r = spawnSync(process.execPath, [BIN, 'hook'], { cwd: s.dir, env: s.E, encoding: 'utf8', input: 'not json' })
  assert.equal(r.status, 0); assert.match(JSON.parse(r.stdout).systemMessage, /could not/)
  const h = spawnSync(process.execPath, [BIN, 'hook'], { cwd: s.dir, env: { ...s.E, CLAUDE_PROJECT_DIR: s.dir, HOME: s.dir, USERPROFILE: s.dir }, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: s.dir }) })
  assert.equal(h.status, 0); assert.match(JSON.parse(h.stdout).systemMessage, /not protecting/)
})
withShop('a damaged copy stops the undo before the first write', s => {
  s.write('a', 'one one one\n'); s.write('b', 'two two two\n'); s.prompt('x'); s.bash('rm a b'); s.stop()
  const files = path.join(s.json('status').store, 'files'); const all = fs.readdirSync(files).flatMap(d => fs.readdirSync(path.join(files, d)).map(f => path.join(files, d, f)))
  fs.writeFileSync(all[0], 'rbroken'); const r = s.run('undo'); assert.equal(r.status, 2); assert.equal(s.has('a') || s.has('b'), false)
})
withShop('control characters in a command cannot reach the terminal or the page', s => {
  s.write('a', '1\n'); s.prompt('x'); s.bash("printf '2\\n' > a # \u001b[2J<script>alert(1)</script>"); s.stop()
  assert.doesNotMatch(s.run('list').stdout, /\u001b/)
  const html = fs.readFileSync(s.run('view').stdout.trim(), 'utf8'); assert.doesNotMatch(html, /<script>/); assert.match(html, /unhappen undo/)
})
withShop('copies are private to the user', s => {
  s.write('.env', 'K=1\n'); s.run('save'); const d = s.json('status').store
  if (process.platform !== 'win32') { assert.equal(fs.statSync(d).mode & 0o77, 0); assert.equal(fs.statSync(path.join(d, 'steps.jsonl')).mode & 0o77, 0) }
})
withShop('clean keeps what the remaining steps need', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.edit('a', '3\n'); s.stop()
  const log = path.join(s.json('status').store, 'steps.jsonl'); const L = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse); L[0].at = L[1].at = '2020-01-01T00:00:00Z'; fs.writeFileSync(log, L.map(x => JSON.stringify(x)).join('\n') + '\n')
  assert.equal(s.json('clean').steps, 2); assert.equal(s.run('undo').status, 0); assert.equal(s.read('a'), '2\n')
})
withShop('forget needs --yes and leaves the project alone', s => {
  s.write('a', '1\n'); s.run('save'); assert.equal(s.run('forget').status, 2); assert.equal(s.run('forget', '--yes').status, 0); assert.equal(s.has('a'), true); assert.equal(s.run('list').status, 2)
})
withShop('edits you make between two steps are never taken for the work of the agent', s => {
  s.write('a', '1\n'); s.write('mine', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.write('mine', '2\n'); s.write('new', 'n\n')
  assert.equal(s.run('undo').status, 0); assert.equal(s.read('a'), '1\n'); assert.equal(s.read('mine'), '2\n'); assert.equal(s.has('new'), true)
  s.run('save'); s.write('mine', '3\n'); assert.equal(s.run('undo').status, 2); assert.equal(s.read('mine'), '3\n')
})
withShop('a range takes out the steps of the agent and keeps yours', s => {
  s.write('a', '1\n'); s.write('mine', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.write('mine', '2\n'); s.edit('b', 'b\n'); s.edit('a', '3\n'); s.stop()
  const L = s.json('list'), agent = L.filter(x => x.kind === 'tool'); const r = s.run('undo', `${agent[0].step}..${agent.at(-1).step}`)
  assert.equal(r.status, 0, r.stdout); assert.equal(s.read('a'), '1\n'); assert.equal(s.has('b'), false); assert.equal(s.read('mine'), '2\n'); assert.match(r.stdout, /kept: step/)
})
withShop('a damaged copy of the present state is saved again before it is replaced', s => {
  s.write('a', 'one one one\n'); s.prompt('x'); s.edit('a', 'two two two\n'); s.stop(); s.run('list')
  const files = path.join(s.json('status').store, 'files'); for (const d of fs.readdirSync(files)) for (const f of fs.readdirSync(path.join(files, d))) if (f.startsWith(createHash('sha256').update('two two two\n').digest('hex'))) fs.writeFileSync(path.join(files, d, f), '')
  assert.equal(s.run('undo').status, 0); assert.equal(s.read('a'), 'one one one\n'); assert.equal(s.run('redo').status, 0); assert.equal(s.read('a'), 'two two two\n')
})
withShop('files without a copy are announced once', s => {
  s.write('big', Buffer.alloc(1.5 * 1024 * 1024)); assert.match(s.hook('UserPromptSubmit', { prompt: 'x' }), /no copy, such as big/); assert.equal(s.hook('Stop'), '')
}, { UNHAPPEN_MAX_FILE_MB: '1' })
withShop('a file replaced by one that is too large is shown, not hidden', s => {
  s.write('a', '1\n'); s.prompt('x'); s.tool('Bash', { command: 'grow' }, () => s.write('a', Buffer.alloc(1.5 * 1024 * 1024))); s.stop()
  const L = s.json('list'); assert.equal(L[0].changes[0].what, 'not saved'); assert.equal(s.run('undo').status, 1); assert.equal(s.run('back', String(L[0].step)).status, 1)
}, { UNHAPPEN_MAX_FILE_MB: '1' })
test('a file that never stops changing does not block the others', async () => {
  const s = shop(); let c
  try {
    s.write('log.txt', ''); s.write('a', '1\n'); s.prompt('x'); s.bash('rm a'); s.stop()
    c = spawn(process.execPath, ['-e', `setInterval(() => require('fs').appendFileSync(${JSON.stringify(s.at('log.txt'))}, 'x'), 2)`]); await new Promise(ok => setTimeout(ok, 300))
    assert.equal(s.run('undo').status, 0); assert.equal(s.read('a'), '1\n')
  } finally { c?.kill('SIGKILL'); s.end() }
})
withShop('renames that only change upper and lower case can be undone', s => {
  s.write('a.txt', '1\n'); s.write('src/x', 'x\n'); s.prompt('x'); s.bash('mv a.txt A.txt && mv src SRC'); s.stop()
  assert.equal(s.run('undo').status, 0); assert.deepEqual(fs.readdirSync(s.dir).sort(), ['a.txt', 'src']); assert.equal(s.read('a.txt'), '1\n'); assert.equal(s.read('src/x'), 'x\n')
})
withShop('a folder replaced by a link can be undone, and the target is safe', s => {
  s.write('d/f', 'mine\n'); s.write('../else/f', 'theirs\n'); s.prompt('x'); s.bash('rm -r d && ln -s ../else d'); s.stop()
  const r = s.run('undo'); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(s.read('d/f'), 'mine\n'); assert.equal(fs.readFileSync(path.join(s.base, 'else/f'), 'utf8'), 'theirs\n')
  assert.equal(s.run('redo').status, 0); assert.equal(fs.readlinkSync(s.at('d')), '../else')
})
withShop('a step whose result is already gone is passed over', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.edit('b', 'b\n'); s.stop(); fs.rmSync(s.at('b')); s.run('undo'); assert.equal(s.read('a'), '1\n')
})
withShop('marks follow an exact return', s => {
  s.write('a', '1\n'); s.write('b', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.edit('b', '2\n'); s.stop()
  s.run('undo'); const u = s.json('list').at(-1).step; assert.equal(s.read('b'), '1\n'); s.run('back', String(u)); assert.equal(s.read('b'), '2\n')
  s.run('undo'); assert.equal(s.read('b'), '1\n'); assert.equal(s.read('a'), '2\n')
})
withShop('--turn stays within one session', s => {
  const A = { session_id: 'A' }, B = { session_id: 'B' }; s.write('a', '1\n')
  s.hook('UserPromptSubmit', { prompt: 'a', ...A }); s.edit('a', '2\n', A); s.hook('UserPromptSubmit', { prompt: 'b', ...B }); s.edit('b', 'b\n', B); s.edit('a2', '2\n', A); s.hook('Stop', A)
  s.run('undo', '--turn'); assert.equal(s.read('a'), '1\n'); assert.equal(s.has('a2'), false); assert.equal(s.has('b'), true)
})
withShop('tools that overlap stay the work of the agent', s => {
  s.write('a', '1\n'); s.prompt('x'); const h = (e, id) => s.hook(e, { tool_name: 'Bash', tool_input: { command: id }, tool_use_id: id })
  h('PreToolUse', 'p'); h('PreToolUse', 'q'); s.write('a', '2\n'); h('PostToolUse', 'p'); s.write('b', 'b\n'); h('PostToolUse', 'q'); s.write('mine', 'm\n'); s.stop()
  assert.deepEqual(s.json('list').map(x => x.kind), ['tool', 'tool', 'between']); s.run('undo', '--turn'); assert.equal(s.read('a'), '1\n'); assert.equal(s.has('b'), false); assert.equal(s.has('mine'), true)
})
const H = (s, e, id, who = {}) => s.hook(e, { tool_name: 'Bash', tool_input: { command: id }, tool_use_id: id, ...who })
withShop('after a refused step your edits are not taken for the work of the agent', s => {
  s.write('a', '1\n'); s.write('mine', '1\n'); s.prompt('x'); s.edit('a', '2\n'); H(s, 'PreToolUse', 'refused'); s.edit('b', 'b\n'); s.write('mine', '2\n')
  s.run('undo'); assert.equal(s.read('mine'), '2\n'); assert.equal(s.has('b'), false); s.run('undo'); assert.equal(s.read('mine'), '2\n'); assert.equal(s.read('a'), '1\n')
  assert.match(s.run('undo').stderr, /may be the agent's work or yours/)
})
withShop('a long step keeps its work when other events happen meanwhile', s => {
  const sub = { agent_id: 'sub1' }
  s.write('a', '1\n'); s.prompt('x'); H(s, 'PreToolUse', 'long', sub); s.stop(); s.prompt('more'); s.hook('SessionStart', { session_id: 'other' }); s.run('save'); s.write('a', '2\n'); H(s, 'PostToolUse', 'long', sub); s.write('mine', 'm\n')
  assert.match(s.run('undo').stdout, /\(long\)/); assert.equal(s.read('a'), '1\n'); assert.equal(s.has('mine'), true)
})
withShop('a mistyped setting never deletes the record of another project', s => {
  s.write('a', '1\n'); s.run('save'); const d = s.json('status').store; const other = path.join(s.base, 'other'); fs.mkdirSync(other)
  const r = spawnSync(process.execPath, [BIN, 'hook'], { cwd: other, env: { ...s.E, UNHAPPEN_KEEP_DAYS: '14d' }, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: other }) })
  assert.equal(fs.existsSync(d), true); assert.match(r.stdout, /UNHAPPEN_KEEP_DAYS is not a number/)
})
withShop('undoing an undo by its number is a redo, and marks stay right after back', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.edit('b', 'b\n'); s.stop(); s.run('undo'); const u = s.json('list').at(-1).step
  s.run('undo', String(u)); assert.equal(s.has('b'), true); s.write('mine', 'm\n'); s.run('save'); const n = s.json('list', '--all').at(-1).step; s.write('mine', 'm2\n'); s.run('back', String(n)); assert.equal(s.read('mine'), 'm\n')
  s.run('undo'); assert.equal(s.has('b'), false); assert.equal(s.read('a'), '2\n')
})
withShop('a small limit keeps recent steps and does not count the present files', s => {
  s.write('big', randomBytes(1500000)); s.write('a', '0'); s.prompt('x'); for (let i = 1; i < 16; i++) s.edit('a', String(i)); s.stop(); s.hook('SessionStart'); assert.equal(s.json('list').length, 15)
}, { UNHAPPEN_MAX_STORE_MB: '1' })
withShop('relink also works after a new record was started', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.stop(); const to = path.join(s.base, 'moved'); fs.renameSync(s.dir, to)
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: to, env: s.E, encoding: 'utf8' })
  assert.match(spawnSync(process.execPath, [BIN, 'hook'], { cwd: to, env: s.E, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: to }) }).stdout, /relink/)
  assert.equal(run('relink', s.dir).status, 0); assert.equal(run('undo').status, 0); assert.equal(fs.readFileSync(path.join(to, 'a'), 'utf8'), '1\n'); assert.equal(run('redo').status, 0)
})
withShop('one unreadable record does not block the rest', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.edit('b', 'b\n'); s.edit('c', 'c\n'); s.stop()
  const d = s.json('status').store, log = fs.readFileSync(path.join(d, 'steps.jsonl'), 'utf8').trim().split('\n').map(JSON.parse); fs.writeFileSync(path.join(d, 'trees', log[0].tree), 'x')
  assert.equal(s.run('list').status, 0); assert.equal(s.run('undo').status, 0); assert.equal(s.has('c'), false)
})
withShop('a lock left behind by a process whose number was used again is removed', s => {
  s.write('a', '1\n'); s.run('save'); const l = path.join(s.json('status').store, 'lock'); fs.writeFileSync(l, String(process.pid)); fs.utimesSync(l, new Date('2020-01-01'), new Date('2020-01-01'))
  const t = Date.now(); assert.equal(s.run('save').status, 0); assert.ok(Date.now() - t < 5000)
})
withShop('a moved project keeps its record with relink', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.stop(); const to = path.join(s.base, 'moved'); fs.renameSync(s.dir, to)
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: to, env: s.E, encoding: 'utf8' })
  assert.match(run('list').stderr, /relink/); assert.equal(run('relink', s.dir).status, 0); assert.equal(run('undo').status, 0); assert.equal(fs.readFileSync(path.join(to, 'a'), 'utf8'), '1\n')
})
withShop('odd file names', s => {
  for (const n of ['constructor', '__proto__', '-rf', 'a\nb', 'toString']) s.write(n, n); s.prompt('x'); s.bash('rm -- constructor __proto__ -rf toString a*'); s.stop()
  assert.equal(s.run('undo').status, 0); for (const n of ['constructor', '__proto__', '-rf', 'a\nb', 'toString']) assert.equal(s.read(n), n)
})
withShop('--dry-run writes nothing', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.stop(); const n = s.json('list', '--all').length
  assert.match(s.run('undo', '--dry-run').stdout, /Would undo/); assert.equal(s.read('a'), '2\n'); assert.equal(s.json('list', '--all').length, n)
})
withShop('run keeps copies while another program works and passes its exit code on', s => {
  s.write('a', '1\n'); const r = s.run('run', '--', 'sh', '-c', 'echo 2 > a; sleep 1; echo 3 > a; exit 7')
  assert.equal(r.status, 7); assert.ok(s.json('list').length >= 2); s.run('undo'); assert.equal(s.read('a'), '2\n')
}, { UNHAPPEN_EVERY_MS: '200' })
test('steps that start together are all recorded', async () => {
  const s = shop(); try {
    s.write('a', '1\n')
    await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise(ok => { const c = spawn(process.execPath, [BIN, 'hook'], { cwd: s.dir, env: s.E, stdio: ['pipe', 'ignore', 'ignore'] }); c.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', cwd: s.dir, tool_name: 'Bash', tool_input: { command: 'c' + i } })); c.on('exit', ok) })))
    const all = s.json('list', '--all'); assert.equal(all.length, 8); assert.equal(new Set(all.map(x => x.step)).size, 8)
  } finally { s.end() }
})
withShop('an undo typed while a step is running does not hide that step', s => {
  s.write('a', '1\n'); s.write('b', '1\n'); s.prompt('x'); s.edit('b', '2\n'); H(s, 'PreToolUse', 'long'); assert.equal(s.run('undo').status, 0); assert.equal(s.read('b'), '1\n')
  s.write('a', '2\n'); H(s, 'PostToolUse', 'long'); assert.match(s.run('undo').stdout, /\(long\)/); assert.equal(s.read('a'), '1\n')
})
withShop('a prompt or a compaction in the middle of a step does not make its work yours', s => {
  s.write('a', '1\n'); s.prompt('x'); H(s, 'PreToolUse', 'one'); s.prompt('also this'); s.write('a', '2\n'); H(s, 'PostToolUse', 'one')
  H(s, 'PreToolUse', 'two'); s.hook('SessionStart', { source: 'compact' }); s.write('b', 'b\n'); H(s, 'PostToolUse', 'two')
  assert.match(s.run('undo').stdout, /\(two\)/); assert.equal(s.has('b'), false); assert.match(s.run('undo').stdout, /\(one\)/); assert.equal(s.read('a'), '1\n')
})
withShop('--turn follows the session that did the work', s => {
  const B = { session_id: 'other' }
  s.write('a', '1\n'); s.prompt('x'); s.edit('b', 'b\n'); H(s, 'PreToolUse', 'mine'); H(s, 'PreToolUse', 'refused', B); s.hook('Stop', B); s.write('a', '2\n'); H(s, 'PostToolUse', 'mine')
  s.run('undo', '--turn'); assert.equal(s.read('a'), '1\n'); assert.equal(s.has('b'), false)
})
withShop('relink never joins the record of the folder around, and asks when the folder is another one', s => {
  s.write('a', '1\n'); s.prompt('x'); s.edit('a', '2\n'); s.edit('c', 'c\n'); s.stop(); s.run('undo')
  const work = path.join(s.base, 'work'), to = path.join(work, 'proj'), other = path.join(s.base, 'other'); fs.mkdirSync(work); fs.mkdirSync(other); fs.writeFileSync(path.join(work, 'a'), 'work\n')
  const run = (cwd, ...a) => spawnSync(process.execPath, [BIN, ...a], { cwd, env: s.E, encoding: 'utf8' })
  run(work, 'save'); fs.renameSync(s.dir, to)
  assert.equal(run(other, 'relink', s.dir).status, 2)
  assert.equal(run(to, 'relink', s.dir).status, 0); assert.equal(run(to, 'undo').status, 0)
  assert.equal(fs.readFileSync(path.join(to, 'a'), 'utf8'), '1\n'); assert.equal(fs.readFileSync(path.join(work, 'a'), 'utf8'), 'work\n')
})
withShop('the lists of files count towards the limit', s => {
  for (let i = 0; i < 1500; i++) s.write('d/' + randomBytes(12).toString('hex'), String(i))
  s.write('a', '0'); s.prompt('x'); for (let i = 1; i < 30; i++) s.edit('a', String(i)); s.stop(); const n = s.json('status'); assert.ok(n.storeBytes > 1.5e6)
  s.hook('SessionStart'); assert.ok(s.json('status').steps < n.steps); s.run('undo'); assert.equal(s.read('a'), '28')
}, { UNHAPPEN_MAX_STORE_MB: '1' })

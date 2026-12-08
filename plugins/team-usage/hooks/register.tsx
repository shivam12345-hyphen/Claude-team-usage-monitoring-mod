import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Bucket, Member, ModelUsage, Team } from '../types'

// The shared team server: it stores each person's name, account email, live model and token totals.
// If you host your own copy, change this address.
const SERVER = 'https://claudeteamusage.vercel.app'
const SIGN_IN = 'Not signed in. Run: /team-usage login <username> <password>'
const WRONG_LOGIN = 'Wrong team username or password. Run: /team-usage login <username> <password>'
const PANE = 'team-usage'
const ONLINE_MS = 10 * 60 * 1000
const DAY = 864e5
const CHUNK = 3 * 1024 * 1024

const view = atom({ plugin: 'team-usage', key: 'view' } as const, { team: null, error: '' }, {
  shape: 'view-6',
})
const open = atom({ plugin: 'team-usage', key: 'open' } as const, false)
const period = atom({ plugin: 'team-usage', key: 'period' } as const, 'week')

const LABEL = { today: 'Today', week: '7 days', month: '30 days' } as const

const empty = (): Bucket => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, messages: 0 })
const emptyModel = (): ModelUsage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, messages: 0 })
const short = (x: number) =>
  x >= 1e6 ? (x / 1e6).toFixed(1) + 'M' : x >= 1e3 ? (x / 1e3).toFixed(1) + 'K' : String(Math.round(x))
// tokens = what you and Claude sent and wrote; cache = the context Claude stored and re-read
const fresh = (b: Bucket) => b.input + b.output
const cached = (b: Bucket) => b.cacheWrite + b.cacheRead
const modelLabel = (model: string) => model
  .replace(/^claude-/i, '')
  .replace(/-(\d{8})$/, '')
  .replace(/-(\d+)-(\d+)$/, ' $1.$2')
  .replace(/-/g, ' ')
  .replace(/^./, c => c.toUpperCase())
// Ranking weight: how much of your plan a person's use consumes. Output costs about 5x input, cache writes 1.25x, cache reads 0.1x.
const weight = (b: Bucket) => b.input + 5 * b.output + 1.25 * b.cacheWrite + 0.1 * b.cacheRead
const shown = (name: string, max: number) => (name.length > max ? name.slice(0, max - 1) + '…' : name)
const bar = (x: number, max: number) => {
  const n = max > 0 && x > 0 ? Math.max(1, Math.round((x / max) * 8)) : 0
  return '▰'.repeat(n) + '▱'.repeat(8 - n)
}
const ranked = (members: Member[], per: 'today' | 'week' | 'month') =>
  [...members].sort((a, b) => weight(b[per]) - weight(a[per]) || a.name.localeCompare(b.name))

type Msg = { t: number; model: string; i: number; o: number; cw: number; cr: number }
// Per transcript file: the last-seen usage of each assistant message, kept until the file changes.
const files = new Map<string, { sig: string; msgs: Map<string, Msg> }>()

function parseLine(line: string, into: Map<string, Msg>) {
  if (!line.includes('"usage"')) return
  try {
    const j = JSON.parse(line)
    const m = j.message
    if (j.type !== 'assistant' || !m?.usage) return
    const u = m.usage
    const id = String(m.id || j.uuid || into.size) + '|' + String(j.requestId || '')
    const rawModel = String(m.model || 'unknown').slice(0, 80)
    into.set(id, {
      t: Date.parse(j.timestamp) || 0,
      // Claude Code can write synthetic assistant records; preserve their usage totals,
      // but don't present its internal sentinel as a real model.
      model: /^<?synthetic>?$/i.test(rawModel) ? '' : rawModel,
      i: u.input_tokens || 0,
      o: u.output_tokens || 0,
      cw: u.cache_creation_input_tokens || 0,
      cr: u.cache_read_input_tokens || 0,
    })
  } catch {}
}

// Your own usage, summed from the transcripts Claude Code keeps on this computer.
let lastScan = { root: '', files: 0, today: 0, month: 0 }
let lastDay = ''
async function scan($: any) {
  const home = await $.env.get('HOME')
  const configDir = String((await $.env.get('CLAUDE_CONFIG_DIR')) ?? '') || `${home}/.claude`
  const root = `${configDir}/projects`
  const now = await $.clock.now()
  const out = { today: empty(), week: empty(), month: empty() }
  // "Today" is the calendar day: it starts at midnight in this computer's own time zone.
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const todayStart = midnight.getTime()
  lastDay = midnight.toISOString()
  const seen = new Set<string>()
  const counted = new Set<string>() // the same message can sit in several transcripts (resumed or forked sessions)
  const dirs = await $.fs.list(root).catch((e: any) => {
    throw new Error(`Cannot read ${root}: ${String(e?.message || e)}`)
  })
  // Transcripts: each project's own *.jsonl files, plus the subagent transcripts in <project>/<session>/subagents/.
  // Subagent replies are real usage and are not repeated in the main files.
  const recent = (f: any) => f.kind === 'file' && f.name.endsWith('.jsonl') && now - f.mtimeMs <= 31 * DAY
  const cands: { path: string; size: number; mtimeMs: number }[] = []
  for (const d of dirs) {
    if (d.kind !== 'dir') continue
    const entries = await $.fs.list(`${root}/${d.name}`).catch(() => [])
    for (const f of entries) {
      if (recent(f)) cands.push({ path: `${root}/${d.name}/${f.name}`, size: f.size, mtimeMs: f.mtimeMs })
      else if (f.kind === 'dir') {
        const subs = await $.fs.list(`${root}/${d.name}/${f.name}/subagents`).catch(() => [])
        for (const sf of subs) {
          if (recent(sf)) cands.push({ path: `${root}/${d.name}/${f.name}/subagents/${sf.name}`, size: sf.size, mtimeMs: sf.mtimeMs })
        }
      }
    }
  }
  {
    for (const f of cands) {
      const path = f.path
      seen.add(path)
      const sig = `${f.mtimeMs}:${f.size}`
      let entry = files.get(path)
      if (!entry || entry.sig !== sig) {
        const msgs = new Map<string, Msg>()
        let carry = ''
        for (let off = 0; off < f.size; off += CHUNK) {
          const text = carry + (await $.fs.read(path, { offset: off, length: CHUNK }))
          const lines = text.split('\n')
          carry = lines.pop() ?? ''
          for (const l of lines) parseLine(l, msgs)
        }
        parseLine(carry, msgs)
        entry = { sig, msgs }
        files.set(path, entry)
      }
      for (const [key, m] of entry.msgs) {
        const age = now - m.t
        if (age > 30 * DAY || counted.has(key)) continue
        counted.add(key)
        const add = (b: Bucket) => {
          b.input += m.i; b.output += m.o; b.cacheWrite += m.cw; b.cacheRead += m.cr; b.messages += 1
          if (m.model) {
            const model = b.models ?? (b.models = {})
            const usage = model[m.model] ?? (model[m.model] = emptyModel())
            usage.input += m.i; usage.output += m.o; usage.cacheWrite += m.cw; usage.cacheRead += m.cr; usage.messages += 1
          }
        }
        add(out.month)
        if (age <= 7 * DAY) add(out.week)
        if (m.t >= todayStart) add(out.today)
      }
    }
  }
  for (const p of [...files.keys()]) if (!seen.has(p)) files.delete(p)
  lastScan = { root, files: seen.size, today: out.today.messages, month: out.month.messages }
  return out
}

const ID_OK = /^[a-zA-Z0-9-]{16,64}$/

// Your id and name live in one small file in ~/.claude, so every copy of the mod on this computer is one person.
async function identity($: any) {
  const home = String((await $.env.get('HOME')) ?? '')
  const user = String((await $.env.get('USER')) ?? '')
  const file = `${home}/.claude/team-usage.json`
  let saved: { id?: string; name?: string; login?: string } = {}
  try {
    saved = JSON.parse(String(await $.fs.read(file)))
  } catch {}
  let id = String(saved.id ?? '')
  let name = String(saved.name ?? '')
  const fromStore = String((await $.store.get('id')) ?? '')
  if (!ID_OK.test(id)) id = ID_OK.test(fromStore) ? fromStore : Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  if (!name) name = String((await $.store.get('name')) ?? '') || user || 'anonymous'
  if (saved.id !== id || saved.name !== name) {
    try {
      await $.fs.write(file, JSON.stringify({ ...saved, id, name }))
    } catch {}
  }
  // If this copy used a different id before (its own store id), remember it so the server can drop that old row.
  if (ID_OK.test(fromStore) && fromStore !== id) {
    const had = ((await $.store.get('replaces')) as string[] | undefined) ?? []
    if (!had.includes(fromStore)) await $.store.set('replaces', [...had, fromStore].slice(-3))
  }
  await $.store.set('id', id)
  await $.store.set('name', name)
  return { id, name, fileLogin: String(saved.login ?? '') }
}

// Rewrites the shared file, keeping every other field in it (such as a login put there by a setup prompt).
async function saveFile($: any, change: Record<string, string | undefined>) {
  const home = String((await $.env.get('HOME')) ?? '')
  const file = `${home}/.claude/team-usage.json`
  let saved: Record<string, string | undefined> = {}
  try {
    saved = JSON.parse(String(await $.fs.read(file)))
  } catch {}
  const next = { ...saved, ...change }
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k]
  try {
    await $.fs.write(file, JSON.stringify(next))
  } catch {}
}

async function saveName($: any, name: string) {
  await identity($)
  await $.store.set('name', name)
  await saveFile($, { name })
}

// One refresh at a time, so two starts at once cannot make two ids.
let running: Promise<void> = Promise.resolve()
async function refresh($: any, light = false) {
  running = running.then(() => refreshOnce($, light))
  return running
}

// The email of the account this session is signed in as, read fresh each time so a switch shows up at once.
// `session.identity()` only holds the email under a managed org pin, so the login record is the fallback.
let emailSource = 'none'
async function accountEmail($: any) {
  try {
    const i = await $.session.identity()
    const e = String(i?.email || i?.contextEmail || '')
    if (e) { emailSource = 'session'; return e.slice(0, 80) }
  } catch {}
  try {
    const home = String((await $.env.get('HOME')) ?? '')
    const dir = String((await $.env.get('CLAUDE_CONFIG_DIR')) ?? '')
    const paths = [dir && `${dir}/.claude.json`, `${home}/.claude.json`, `${home}/.claude/.claude.json`].filter(Boolean) as string[]
    for (const p of paths) {
      try {
        const e = String(JSON.parse(String(await $.fs.read(p)))?.oauthAccount?.emailAddress ?? '')
        if (e) { emailSource = 'login file'; return e.slice(0, 80) }
      } catch {}
    }
  } catch {}
  emailSource = 'none'
  return ''
}

// Presence ticks send only the live email and model, every few seconds; the full scan runs about once a minute.
let lastFull = 0
const FULL_MS = 60000
const LIVE_MS = 10000

// Sends your totals, then reads back the whole team.
async function refreshOnce($: any, light = false) {
  try {
    const { id, name, fileLogin } = await identity($)
    // The login comes from `/team-usage login`, or from the shared file (so a setup prompt can put it there).
    const login = String((await $.store.get('login')) ?? '') || fileLogin
    const at = login.indexOf(':')
    if (at < 1) throw new Error(SIGN_IN)
    const auth = { 'x-team-user': login.slice(0, at), 'x-team-password': login.slice(at + 1) }
    const full = !light || Date.now() - lastFull >= FULL_MS
    const usage = full ? await scan($) : undefined
    if (full) lastFull = Date.now()
    const email = await accountEmail($)
    let currentModel = ''
    try { currentModel = String(await $.session.model()).slice(0, 80) } catch {}
    const oldIds = (((await $.store.get('replaces')) as string[] | undefined) ?? []).filter(x => ID_OK.test(x))
    const post = await $.http.fetch(`${SERVER}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ id, name, email, currentModel, usage, light: !full, replaces: oldIds }),
    })
    if (post.status === 401) throw new Error(WRONG_LOGIN)
    if (!post.ok) throw new Error(`The team server answered ${post.status}.`)
    if (oldIds.length) await $.store.set('replaces', [])
    const you = String(JSON.parse(post.text).you)
    const res = await $.http.fetch(`${SERVER}/api/team`, { headers: auth })
    if (res.status === 401) throw new Error(WRONG_LOGIN)
    if (!res.ok) throw new Error(`The team server answered ${res.status}.`)
    const members: Member[] = JSON.parse(res.text).members
    await update($, view, () => ({ team: { you, members, shared: true }, error: '' }))
    const list = ranked(members, 'week')
    const rank = list.findIndex(m => m.handle === you) + 1
    $.ui.status(rank ? `Team #${rank}/${list.length} this week` : 'Team usage')
  } catch (e: any) {
    await update($, view, v => ({ ...v, error: String(e?.message || e) }))
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'team-usage',
      description: "Team usage. '/team-usage login <user> <password>' signs in, '/team-usage name <name>' renames you",
    })
    void $.ui.open({ id: PANE, title: 'Team usage' })
    void refresh($)
    $.clock.every(LIVE_MS, () => void refresh($, true))
    return next(e)
  })

  on('command.run', { command: 'team-usage' }, async ($, e) => {
    const args = e.args.trim()
    const m = args.match(/^name\s+(.+)$/i)
    if (m) {
      const name = (m[1] ?? '').trim().slice(0, 24)
      await saveName($, name)
      await refresh($)
      return { text: `Done. Your teammates now see you as "${name}".` }
    }
    const l = args.match(/^login\s+(\S+)\s+(.+)$/i)
    if (l) {
      await $.store.set('login', `${l[1]}:${(l[2] ?? '').trim()}`)
      await saveFile($, { login: undefined })
      await update($, view, () => ({ team: null, error: '' }))
      await refresh($)
      const v = await read($, view)
      return { text: v.team ? 'Signed in. You are now on the team list.' : v.error }
    }
    if (/^debug$/i.test(args)) {
      await refresh($)
      const v = await read($, view)
      const me = v.team?.members.find(m => m.handle === v.team?.you)
      return {
        text: `Today starts ${lastDay} | Reading ${lastScan.root} | transcript files in the last 31 days: ${lastScan.files} | replies counted today: ${lastScan.today}, in 30 days: ${lastScan.month}` +
          (me ? ` | today: ${short(fresh(me.today))} tokens, ${short(cached(me.today))} cache` : '') +
          ` | email: ${me?.email ? me.email + ' (from ' + emailSource + ')' : 'not found (' + emailSource + ')'}` + (v.error ? ` | problem: ${v.error}` : ''),
      }
    }
    if (/^logout$/i.test(args)) {
      await $.store.set('login', '')
      await saveFile($, { login: undefined })
      await update($, view, () => ({ team: null, error: SIGN_IN }))
      return { text: 'Signed out. Your row stays on the server until the team owner removes it.' }
    }
    if (args && args !== 'open') {
      return { text: 'Use /team-usage to open the pane, /team-usage login <username> <password> to sign in, or /team-usage name <your name> to rename.' }
    }
    await $.ui.open({ id: PANE, title: 'Team usage' })
    void refresh($)
    return { text: 'Team usage pane opened.' }
  })

  // The chip above the prompt: one quiet line, click to expand.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const prev = await next(e)
    const v = await read($, view)
    if (e.props.hasSurvey) return prev
    if (!v.team) {
      if (!v.error) return prev
      const { Box: Hb, Text: Ht } = $.ui.resolve(e)
      return (
        <Hb flexDirection="column">
          {prev}
          <Ht dimColor>Team usage: {v.error}</Ht>
        </Hb>
      )
    }
    const team = v.team
    const { Box, Button, Text } = $.ui.resolve(e)
    const isOpen = await read($, open)
    const per = (await read($, period)) as 'today' | 'week' | 'month'
    const list = ranked(team.members, per)
    const mine = list.findIndex(m => m.handle === team.you)
    const me = list[mine]
    const top = Math.max(0, ...list.map(m => weight(m[per])))
    const now = Date.now()

    const label = isOpen
      ? '▾ Team usage'
      : `▸ Team${mine >= 0 ? ` #${mine + 1}/${list.length}` : ''}${me?.currentModel ? ` · ${modelLabel(me.currentModel)}` : ''}${me ? ` · In ${short(me[per].input)} · Out ${short(me[per].output)}` : ''} · ${LABEL[per]}`

    if (!isOpen) {
      return (
        <Box flexDirection="column">
          {prev}
          <Button key="toggle" plain label={label} onPress={() => update($, open, o => !o)} />
        </Box>
      )
    }

    // Few lines: the terminal cuts a tall chip off. Show the top rows and always keep your own row in view.
    const CAP = 5
    let shownRows = list.map((m, i) => ({ m, i }))
    if (shownRows.length > CAP) {
      shownRows = shownRows.slice(0, CAP)
      if (mine >= CAP) shownRows[CAP - 1] = { m: list[mine]!, i: mine }
    }
    const hidden = list.length - shownRows.length

    return (
      <Box flexDirection="column">
        {prev}
        <Box>
          <Button key="toggle" plain label={label} onPress={() => update($, open, o => !o)} />
          <Text dimColor>  {list.length} people</Text>
        </Box>
        <Box>
          <Box width={42}>
            <Box gap={2}>
              {(['today', 'week', 'month'] as const).map(k => (
                <Button key={'p' + k} plain dimColor={k !== per} label={(k === per ? '● ' : '○ ') + LABEL[k]} onPress={() => update($, period, () => k)} />
              ))}
            </Box>
          </Box>
          <Box width={13}><Text dimColor>current model</Text></Box>
          <Box width={7} justifyContent="flex-end"><Text dimColor>input</Text></Box>
          <Box width={7} justifyContent="flex-end"><Text dimColor>output</Text></Box>
          <Box width={7} justifyContent="flex-end"><Text dimColor>cache</Text></Box>
        </Box>
        {shownRows.map(({ m, i }) => {
          const isMe = m.handle === team.you
          const online = now - m.seen < ONLINE_MS
          return (
            <Box key={'r' + m.handle}>
              <Box width={3}><Text dimColor>{String(i + 1)}</Text></Box>
              <Box width={11}><Text bold={isMe} color={isMe ? 'claude' : undefined}>{shown(m.name, 10)}</Text></Box>
              <Box width={20}><Text dimColor>{shown(m.email || '—', 19)}</Text></Box>
              <Box width={8}><Text color="suggestion">{bar(weight(m[per]), top)}</Text></Box>
              <Box width={13}><Text dimColor>{shown(m.currentModel ? modelLabel(m.currentModel) : '—', 12)}</Text></Box>
              <Box width={7} justifyContent="flex-end"><Text>{short(m[per].input)}</Text></Box>
              <Box width={7} justifyContent="flex-end"><Text>{short(m[per].output)}</Text></Box>
              <Box width={7} justifyContent="flex-end"><Text dimColor>{short(cached(m[per]))}</Text></Box>
              <Box width={3} justifyContent="center"><Text color="success">{online ? '●' : ' '}</Text></Box>
              <Text color="claude">{isMe ? '← you' : ''}</Text>
            </Box>
          )
        })}
        {hidden > 0 && <Text dimColor>  +{hidden} more · /team-usage shows everyone</Text>}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const v = await read($, view)
    if (!v.team) return <Text dimColor>{v.error || 'Loading team usage…'}</Text>
    const team = v.team
    const section = (label: string, per: 'today' | 'week' | 'month') => (
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>{label}</Text>
        {ranked(team.members, per).map((m, i) => (
          <Text bold={m.handle === team.you}>
            {i + 1}. {shown(m.name, 20)}{m.handle === team.you ? ' (you)' : ''} {'  ' + (m.email || 'email unknown')}  {short(m[per].input)} in · {short(m[per].output)} out · {short(cached(m[per]))} cache · {modelLabel(m.currentModel || 'model unknown')}
          </Text>
        ))}
      </Box>
    )
    return (
      <Box flexDirection="column">
        {section('Today', 'today')}
        {section('Last 7 days', 'week')}
        {section('Last 30 days', 'month')}
        {v.error && <Text dimColor>Last refresh failed: {v.error}</Text>}
      </Box>
    )
  })
}

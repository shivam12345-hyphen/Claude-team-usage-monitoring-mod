// The team server: POST /api/sync, GET /api/team, POST /api/remove.
// Deployed with verify_jwt off: every request is checked against the team login below (TEAM_USER, TEAM_PASSWORD secrets).

const MAX_MEMBERS = 200
const STALE_MS = 14 * 864e5 // rows that have not synced for two weeks are deleted
const MAX_BODY = 64 * 1024
const FAIL_WINDOW_MS = 15 * 60 * 1000
const MAX_FAILS = 20 // wrong logins from one address within the window before it is locked out

const json = (body: unknown, status = 200) => Response.json(body, { status })

function secretKey(): string {
  try {
    const k = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}').default
    if (k) return String(k)
  } catch {}
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
}

async function db(path: string, method = 'GET', body?: unknown, prefer?: string): Promise<any> {
  const key = secretKey()
  const headers: Record<string, string> = { apikey: key, 'Content-Type': 'application/json' }
  if (!key.startsWith('sb_')) headers.Authorization = `Bearer ${key}` // legacy keys are tokens
  if (prefer) headers.Prefer = prefer
  const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`database ${res.status}: ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}

const sha256 = async (x: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(x)))
const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('')
const handleOf = async (id: string) => hex(await sha256(id)).slice(0, 10)

// Compares two secrets in the same time whether or not they match.
async function same(a: string, b: string) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)])
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!
  return diff === 0
}

// Returns null when the request may continue, or the response to send back. Fails closed without the secrets.
async function guard(req: Request): Promise<Response | null> {
  const user = Deno.env.get('TEAM_USER')
  const pass = Deno.env.get('TEAM_PASSWORD')
  if (!user || !pass) return json({ error: 'TEAM_USER and TEAM_PASSWORD are not set on the server' }, 503)
  const ip = req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',').pop()?.trim() ?? 'unknown'
  const ipHash = hex(await sha256(ip)).slice(0, 32)
  const since = new Date(Date.now() - FAIL_WINDOW_MS).toISOString()
  const fails = await db(`auth_failures?select=id&ip_hash=eq.${ipHash}&at=gte.${since}&limit=${MAX_FAILS}`)
  if (fails.length >= MAX_FAILS) return json({ error: 'too many wrong logins, try again in 15 minutes' }, 429)
  const userOk = await same(req.headers.get('x-team-user') ?? '', user)
  const passOk = await same(req.headers.get('x-team-password') ?? '', pass)
  if (userOk && passOk) return null
  await db('auth_failures', 'POST', { ip_hash: ipHash })
  await db(`auth_failures?at=lt.${since}`, 'DELETE')
  await new Promise(r => setTimeout(r, 500))
  return json({ error: 'wrong team username or password' }, 401)
}

const cleanName = (x: unknown) => String(x ?? '').replace(/[^\p{L}\p{N} ._'-]/gu, '').trim().slice(0, 24) || 'anonymous'
const cleanModel = (x: unknown) => String(x ?? '').replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 80)
const num = (x: unknown) => (Number.isFinite(+(x as number)) && +(x as number) >= 0 ? Math.min(+(x as number), 1e12) : 0)
const counts = (u: any) => ({
  input: num(u?.input), output: num(u?.output), cacheWrite: num(u?.cacheWrite), cacheRead: num(u?.cacheRead), messages: num(u?.messages),
})
const bucket = (b: any) => {
  const models: Record<string, ReturnType<typeof counts>> = {}
  if (b?.models && typeof b.models === 'object' && !Array.isArray(b.models)) {
    for (const [name, usage] of Object.entries(b.models).slice(0, 20)) {
      const model = cleanModel(name)
      if (model && model !== '__proto__') models[model] = counts(usage)
    }
  }
  return { ...counts(b), models }
}
const ID_OK = /^[a-zA-Z0-9-]{16,64}$/

async function readBody(req: Request): Promise<any> {
  const text = await req.text()
  if (text.length > MAX_BODY) return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

// Each install posts its own totals. Only a hash of its random id is shown to others, so nobody else can update the row.
async function sync(req: Request) {
  const body = await readBody(req)
  if (!body) return json({ error: 'bad json' }, 400)
  const id = String(body.id ?? '')
  if (!ID_OK.test(id)) return json({ error: 'bad id' }, 400)
  const handle = await handleOf(id)
  const rows: { handle: string }[] = await db(`team_members?select=handle&limit=${MAX_MEMBERS + 1}`)
  if (rows.length >= MAX_MEMBERS && !rows.some(r => r.handle === handle)) return json({ error: 'team is full' }, 429)
  const data = {
    name: cleanName(body.name), currentModel: cleanModel(body.currentModel),
    today: bucket(body.usage?.today), week: bucket(body.usage?.week), month: bucket(body.usage?.month),
  }
  await db('team_members?on_conflict=handle', 'POST', { handle, data, seen: new Date().toISOString() }, 'resolution=merge-duplicates')
  // An install that switched id names its own old ids, so only the caller's earlier rows can be removed this way.
  for (const old of Array.isArray(body.replaces) ? body.replaces.slice(0, 3) : []) {
    if (!ID_OK.test(String(old))) continue
    const oldHandle = await handleOf(String(old))
    if (oldHandle !== handle) await db(`team_members?handle=eq.${oldHandle}`, 'DELETE')
  }
  return json({ you: handle })
}

// The model used most today, else this week, else this month: for installs that sent no live model.
const topModel = (m: any) => {
  for (const k of ['today', 'week', 'month']) {
    const ms = m?.[k]?.models ?? {}
    const top = Object.keys(ms).sort((a, b) => ms[b].messages - ms[a].messages)[0]
    if (top) return top
  }
  return ''
}

async function team() {
  const now = Date.now()
  await db(`team_members?seen=lt.${new Date(now - STALE_MS).toISOString()}`, 'DELETE')
  const rows: { handle: string; data: any; seen: string }[] = await db(`team_members?select=handle,data,seen&limit=${MAX_MEMBERS}`)
  const members = rows.map(({ handle, data, seen }) => ({
    handle, name: cleanName(data.name), seen: Date.parse(seen), currentModel: String(data.currentModel || topModel(data)),
    today: data.today, week: data.week, month: data.month,
  }))
  return json({ updated: now, members })
}

// Removes one row by its public handle (as shown by /api/team).
async function remove(req: Request) {
  const handle = String((await readBody(req))?.handle ?? '')
  if (!/^[a-f0-9]{10}$/.test(handle)) return json({ error: 'bad handle' }, 400)
  const gone = await db(`team_members?handle=eq.${handle}`, 'DELETE', undefined, 'return=representation')
  return json({ removed: gone?.length ?? 0 })
}

Deno.serve(async req => {
  try {
    const path = new URL(req.url).pathname
    const route =
      req.method === 'POST' && path.endsWith('/api/sync') ? sync
      : req.method === 'GET' && path.endsWith('/api/team') ? team
      : req.method === 'POST' && path.endsWith('/api/remove') ? remove
      : null
    if (!route) return json({ error: 'not found' }, 404)
    return (await guard(req)) ?? (await route(req))
  } catch (e) {
    console.error(e) // details stay in the server log
    return json({ error: 'server error' }, 503)
  }
})

/**
 * host 半边：代浏览器半边调用 ITEDU，并把结果落到本地配置。
 *
 * 为什么必须放在 host：浏览器里直接打 azy.ohhub.net 会被 CORS 与 Cookie
 * SameSite 拦（外壳的 origin 不是 azy），而且取回的算力密钥不该经过页面——它
 * 只在这里存活一次，随即写进 harness 凭据存储。
 *
 * 三个落点，各自的约束：
 *
 * 1. 会话 cookie → `~/.dsh/storages/aizhiye-entry/state.json`。只是会话，不是密钥。
 * 2. 算力密钥 → harness 凭据存储（`ctx.credentials`，或文件
 *    `~/.dsh/.credentials.yaml` 的 `refs` 段）。配置文件里只出现引用名。
 * 3. provider 路由 → `~/.dsh/profiles/<profile>/cordis.patch.yml` 的
 *    `llm-pi-ai.config.providers.aizhiye`。按 README 的约定，路由只写
 *    `apiKeyEnv: AIZHIYE_KEY`，绝不写密钥本身。
 *
 * 配置写入幂等：重复执行只覆盖 `aizhiye` 这一段，别的 provider 与注释保持原样。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dropCredentialRef, dropProviderConfig, upsertCredentialRef, upsertProviderConfig } from './lib/yaml-edit.js'

export const name = 'dsh-aizhiye'

const PREFIX = '/aizhiye-entry-api'
const ORIGIN = 'https://azy.ohhub.net'
const GATEWAY = 'https://ohhub.net/v1'
const PROVIDER_ID = 'aizhiye'
const CREDENTIAL_REF = 'AIZHIYE_KEY'
const PROVIDER_LABEL = '爱职业（算力）'

/** 传给纯函数的一处集中声明，避免两边各写一份字面量。 */
const PROVIDER_SPEC = {
  id: PROVIDER_ID,
  label: PROVIDER_LABEL,
  credentialRef: CREDENTIAL_REF,
  baseURL: GATEWAY,
}

/**
 * 各模型真实的容量。网关的 `/models` 只返回 id 与 name，不带上下文长度与输出上限，
 * 只能按 id 维护；`dsh-llm-pi-ai` 的取值顺序是「模型条目 > provider 级默认」，
 * 所以这里写进模型条目，provider 级默认只留给未知模型兜底。
 *
 * 上下文按网关实测值填，不照抄官方文档：DeepSeek 官方标 1M，但这个中继部署的
 * `max_model_len` 只有 397312。`maxTokens` 必须给输入留足余量——它和输入共享同一个
 * 上下文，写满（393216）会让 5000 token 的 system prompt 直接溢出：
 * `Requested token count exceeds the model's maximum context length of 397312`。
 */
const MODEL_LIMITS = {
  'DeepSeek-V4.1-Flash-1017': { contextWindow: 397312, maxTokens: 65536 },
}

/**
 * 不列入模型清单的 id。
 *
 * `PaddleOCR-VL-1.5` 是 OCR 模型，不支持工具调用；而 harness 每条请求都带 tools，
 * 选中它必然 400（`"auto" tool choice requires --enable-auto-tool-choice …`）。
 * 列出来只会多一个点不开的选项。
 */
const EXCLUDED_MODELS = new Set(['PaddleOCR-VL-1.5'])


/**
 * 改名（2026-11-23，`dsh-azy-entry` → `dsh-aizhiye`）之前用的标识。
 *
 * 留着只为清理：旧 provider 段指向一个已不存在的凭据名，不删的话 DSH 的模型
 * 列表里会多出一组永远连不上的模型。清理带特征校验，别家同名 provider 不动。
 */
const LEGACY = {
  providerId: 'itedu',
  credentialRef: 'ITEDU_AZY_KEY',
}

/** 只做图片生成的模型不进聊天路由，否则模型选择器里会多出必然报错的项。 */
function isChatModel(model) {
  const kinds = Array.isArray(model?.supported_endpoint_types) ? model.supported_endpoint_types : []
  if (kinds.length === 0) return true
  return kinds.includes('openai')
}

// ------------------------------------------------------------------ 落点路径

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function statePath() {
  return path.join(dshHome(), 'storages', 'aizhiye-entry', 'state.json')
}

function credentialsPath() {
  return path.join(dshHome(), '.credentials.yaml')
}

/**
 * profile 目录：优先用显式配置，其次取进程命令行里的 `--profile`，
 * 最后按 `profiles/desktop` 兜底（本机就这一个 profile）。
 */
function profileDir() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  const named = process.argv.join(' ').match(/--profile[= ]([\w.-]+)/)
  return path.join(dshHome(), 'profiles', named ? named[1] : 'desktop')
}

function patchPath() {
  return path.join(profileDir(), 'cordis.patch.yml')
}

// ------------------------------------------------------------------ 小工具

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON')
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** 只用于界面上让人确认「配的是哪一把」，不用于任何请求。 */
function maskKey(key) {
  if (!key || key.length < 12) return '••••'
  return `${key.slice(0, 4)}••••${key.slice(-4)}`
}

// ------------------------------------------------------------------ ITEDU 调用

async function itedu(pathname, { method = 'GET', body, cookie, schoolId } = {}) {
  const headers = { Accept: 'application/json', Origin: ORIGIN, Referer: `${ORIGIN}/login` }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cookie) headers.Cookie = cookie
  if (schoolId) headers['X-School-Id'] = String(schoolId)

  let response
  try {
    response = await fetch(ORIGIN + pathname, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    throw new HttpError(502, `连不上 ${ORIGIN}：${error?.message ?? error}`)
  }

  const text = await response.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }

  const rawCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : response.headers.get('set-cookie')
        ? [response.headers.get('set-cookie')]
        : []

  return {
    status: response.status,
    data,
    text,
    cookies: rawCookies.map(value => String(value).split(';')[0]).filter(Boolean),
  }
}

function upstreamMessage(result, fallback) {
  const detail = result?.data?.detail || result?.data?.error || result?.data?.message
  return typeof detail === 'string' && detail.trim() ? detail : fallback
}

/**
 * 两套算力接口，按会话里的角色选。
 *
 * ITEDU 把「我自己的 token」拆成了两条路：教师走 `/api/v1/compute/tokens`，学员走
 * `/api/v1/learner/compute/tokens`，两边的 handler 各自校验 role，走错门一律 403
 * `Permission denied`。字段与 reveal 语义完全一致（reveal 共用同一个 handler，都按
 * 当前会话用户取自己的 token），所以差别只在路径前缀。
 */
export function computeEndpoints(role) {
  const base = role === 'teacher' ? '/api/v1/compute/tokens' : '/api/v1/learner/compute/tokens'
  return {
    list: base,
    key: tokenId => `${base}/${encodeURIComponent(tokenId)}/key`,
  }
}

/**
 * 从列表里挑出「真正归这个账号」的密钥。
 *
 * 教师接口按 `teacher_id` 取数，同一份列表混着两类：`kind='teacher'` 是他自己的
 * 一把，`kind='student'` 是他分配给学生的那些（`teacher_id` 也是他，`learner_id`
 * 是学生）。后者不是给教师用的——reveal 按 `learner_id` 校验，教师取只会失败。
 * 页面上也把这两类分在两个页签，「我的Token密钥」= `kind='teacher'`。
 *
 * 学员接口按 `learner_id` 取数，返回的本就都是自己的，不必再筛。
 */
export function pickOwnTokens(role, items) {
  const list = Array.isArray(items) ? items : []
  return role === 'teacher' ? list.filter(token => token && token.kind === 'teacher') : list
}

// ------------------------------------------------------------------ 状态文件

const EMPTY_STATE = { username: '', displayName: '', cookie: '', schoolId: null, savedAt: 0 }

async function readState() {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath(), 'utf8'))
    return { ...EMPTY_STATE, ...parsed }
  } catch {
    return { ...EMPTY_STATE }
  }
}

async function writeState(next) {
  const file = statePath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
}

// ------------------------------------------------------------------ 凭据

/**
 * 凭据服务只能经 Cordis 声明后访问：直接读未声明的 `ctx.credentials` 会抛
 * `cannot get property "credentials" without inject`（2026-11-23 实际踩到，点
 * 「配置到 Harness」才暴露）。所以不在请求路径里碰 `ctx`，而是由 `apply` 里的
 * `ctx.inject(['credentials'], …)` 把服务交进来；没装该服务（或注入未完成）时
 * `writeCredential` 退回直接写 `~/.dsh/.credentials.yaml` 的 `refs` 段。
 */
let credentialsService = null

async function writeCredential(refName, value) {
  const service = credentialsService
  if (service && typeof service.set === 'function') {
    try {
      await service.set(refName, value)
      await retireLegacyCredential()
      return 'service'
    } catch (error) {
      // 服务在但拒绝写入（只读实现等）时退回文件，不让整条链路失败。
      if (!/read.?only|not.?writable/i.test(String(error?.message ?? ''))) throw error
    }
  }

  const file = credentialsPath()
  let existing = ''
  try {
    existing = await fs.readFile(file, 'utf8')
  } catch {
    existing = ''
  }
  const next = upsertCredentialRef(existing, refName, value)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, next.endsWith('\n') ? next : `${next}\n`, { encoding: 'utf8', mode: 0o600 })
  await retireLegacyCredential()
  return 'file'
}

/**
 * 清掉改名前的旧引用名。写新名成功后才调用；旧名不存在时什么也不做。
 *
 * 服务能 unset 就交给它（它自己管锁与热更新），否则直接改文件——文件里留一条
 * 无人引用的密钥不算错，但会让人误以为插件还在用它。
 */
async function retireLegacyCredential() {
  const service = credentialsService
  if (service && typeof service.unset === 'function') {
    try {
      await service.unset(LEGACY.credentialRef)
      return
    } catch {
      // 落到文件路径再试一次
    }
  }

  const file = credentialsPath()
  let existing = ''
  try {
    existing = await fs.readFile(file, 'utf8')
  } catch {
    return
  }
  const next = dropCredentialRef(existing, LEGACY.credentialRef)
  if (next !== existing) await fs.writeFile(file, next, { encoding: 'utf8', mode: 0o600 })
}

// ------------------------------------------------------------------ provider 配置

async function writeProviderConfig(models) {
  const file = patchPath()
  let yaml
  try {
    yaml = await fs.readFile(file, 'utf8')
  } catch {
    throw new HttpError(500, `找不到 profile 补丁文件：${file}`)
  }

  // 先把改名前的 provider 段清掉再写新段：否则配置里会同时留着 `itedu`（指向
  // 已删除的凭据名）与 `aizhiye`，模型列表里多一组永远连不上的模型。
  const pruned = dropProviderConfig(yaml, { id: LEGACY.providerId, baseURL: GATEWAY, credentialRef: LEGACY.credentialRef })
  const next = upsertProviderConfig(pruned, models, PROVIDER_SPEC)
  if (next === null) {
    throw new HttpError(500, `补丁文件里没有 llm-pi-ai 项，未改动：${file}`)
  }
  if (next !== yaml) {
    await fs.writeFile(`${file}.aizhiye-bak`, yaml, 'utf8')
    await fs.writeFile(file, next, 'utf8')
  }
  return { file, changed: next !== yaml }
}

// ------------------------------------------------------------------ 业务动作

async function sessionSnapshot(state) {
  if (!state.cookie) throw new HttpError(401, '还没有登录')

  const session = await itedu('/api/v1/auth/session', { cookie: state.cookie })
  if (session.status === 401 || session.status === 403) {
    throw new HttpError(401, '登录状态已失效，请重新登录')
  }
  if (session.status !== 200) {
    throw new HttpError(502, upstreamMessage(session, `读取会话失败（HTTP ${session.status}）`))
  }

  const schools = Array.isArray(session.data?.schools) ? session.data.schools : []
  const schoolId = state.schoolId ?? schools[0]?.school_id ?? null
  const user = session.data?.user ?? {}
  const role = user.role ?? ''
  const endpoints = computeEndpoints(role)

  let tokens = []
  let tokenError = ''
  if (schoolId) {
    const list = await itedu(endpoints.list, { cookie: state.cookie, schoolId })
    if (list.status === 200) {
      tokens = pickOwnTokens(role, list.data?.items)
    } else if (list.status === 403) {
      // 走错门或首次登录未改密都会到这里。后端原文只有一句 Permission denied，
      // 直接摊给用户等于什么都没说，所以按角色替他说清下一步。
      tokenError = role === 'teacher' || role === 'learner'
        ? '这个账号暂时读不到算力密钥。若刚用初始密码登录过，请先在爱职业里改完密码，再回到这里点「重新读取」。'
        : '这个账号的角色不在算力白名单内，读不到算力密钥。'
    } else {
      tokenError = upstreamMessage(list, `读取算力密钥失败（HTTP ${list.status}）`)
    }
  } else {
    tokenError = '账号没有关联学校，取不到算力密钥'
  }

  return {
    user: {
      username: user.username ?? state.username,
      displayName: user.display_name ?? state.displayName,
      role,
    },
    schoolId,
    tokens: tokens.map(token => ({
      id: token.external_token_id,
      name: token.name,
      kind: token.kind,
      allocated: token.allocated_quota ?? 0,
      remain: token.remain_quota ?? 0,
      used: token.used_quota ?? 0,
      status: token.status,
      expiresAt: token.expires_at ?? 0,
      keyAvailable: token.key_available !== false,
    })),
    tokenError,
  }
}

async function revealKey(state, tokenId) {
  const snapshot = await sessionSnapshot(state)
  const token =
    snapshot.tokens.find(item => item.id === tokenId) ??
    snapshot.tokens.find(item => item.status === 'active' && item.keyAvailable) ??
    snapshot.tokens[0]
  if (!token) throw new HttpError(404, snapshot.tokenError || '这个账号没有可用的算力密钥')
  if (!token.keyAvailable) throw new HttpError(409, '这把密钥当前不可取回，请到爱职业的算力页面查看')

  const endpoints = computeEndpoints(snapshot.user.role)
  const result = await itedu(endpoints.key(token.id), {
    method: 'POST',
    cookie: state.cookie,
    schoolId: snapshot.schoolId,
    body: {},
  })
  if (result.status === 403) {
    // 这个 403 只有两种来源：角色不在白名单，或账号还挂着「必须改初始密码」。
    // 角色已在选路径时定过，所以这里多半是后者——把下一步说出来，别只丢一句
    // Permission denied。
    throw new HttpError(403, '这个账号暂时不能取回密钥。若这是用初始密码登录的，先在爱职业里改完密码，再回来点「重新读取」。')
  }
  if (result.status !== 200) {
    throw new HttpError(result.status >= 500 ? 502 : result.status, upstreamMessage(result, '取回算力密钥失败'))
  }
  const key = result.data?.key ?? ''
  if (!key) throw new HttpError(502, '爱职业返回的密钥为空')
  return { key, token }
}

async function listGatewayModels(key) {
  let response
  try {
    response = await fetch(`${GATEWAY}/models`, { headers: { Authorization: `Bearer ${key}` } })
  } catch (error) {
    throw new HttpError(502, `连不上网关 ${GATEWAY}：${error?.message ?? error}`)
  }
  if (response.status === 401) throw new HttpError(409, '这把密钥在网关侧不被接受，可能已过期')
  if (!response.ok) throw new HttpError(502, `网关拒绝列出模型（HTTP ${response.status}）`)

  const payload = await response.json().catch(() => null)
  const items = Array.isArray(payload?.data) ? payload.data : []
  const models = items
    .filter(item => isChatModel(item) && !EXCLUDED_MODELS.has(item.id))
    .map(item => ({
      id: item.id,
      name: item.name || item.id,
      ...MODEL_LIMITS[item.id],
    }))
  if (models.length === 0) throw new HttpError(502, '网关没有返回可用的聊天模型')
  return models
}

// ------------------------------------------------------------------ HTTP 入口

function createHandler() {
  return async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://azy.local')
    const route = url.pathname.replace(new RegExp(`^${PREFIX}`), '') || '/'
    const method = (req.method ?? 'GET').toUpperCase()

    try {
      if (route === '/state' && method === 'GET') {
        const state = await readState()
        if (!state.cookie) return sendJson(res, 200, { ok: true, signedIn: false })
        const snapshot = await sessionSnapshot(state)
        return sendJson(res, 200, { ok: true, signedIn: true, ...snapshot })
      }

      if (route === '/login' && method === 'POST') {
        const { username, password } = await readJson(req)
        if (!username || !password) throw new HttpError(400, '请填写账号与密码')

        const login = await itedu('/api/v1/auth/login', { method: 'POST', body: { username, password } })
        if (login.status === 401 || login.status === 403) throw new HttpError(401, '账号或密码不正确')
        if (login.status === 429) throw new HttpError(429, '尝试过于频繁，请一分钟后再试')
        if (login.status !== 200) throw new HttpError(502, upstreamMessage(login, `登录失败（HTTP ${login.status}）`))
        if (login.cookies.length === 0) throw new HttpError(502, '登录成功但没拿到会话 Cookie')

        const user = login.data?.user ?? {}
        const state = {
          username: user.username ?? String(username),
          displayName: user.display_name ?? '',
          cookie: login.cookies.join('; '),
          schoolId: null,
          savedAt: Date.now(),
        }
        await writeState(state)
        const snapshot = await sessionSnapshot(state)
        return sendJson(res, 200, { ok: true, signedIn: true, ...snapshot })
      }

      if (route === '/logout' && method === 'POST') {
        const state = await readState()
        if (state.cookie) {
          await itedu('/api/v1/auth/logout', { method: 'POST', cookie: state.cookie, body: {} }).catch(() => null)
        }
        await writeState({ ...EMPTY_STATE })
        return sendJson(res, 200, { ok: true, signedIn: false })
      }

      if (route === '/apply' && method === 'POST') {
        const body = await readJson(req)
        const state = await readState()
        const { key, token } = await revealKey(state, body?.tokenId)
        const models = await listGatewayModels(key)
        // 先写 provider 段、再写凭据：这一步会顺手删掉改名前的旧 provider 与旧
        // 凭据名。反过来的话，万一写配置失败（比如 profile 缺 llm-pi-ai），旧凭据
        // 已经删了、旧 provider 还在，用户的模型列表会当场全废；按这个顺序失败，
        // 旧配置原封不动，重试一次即可。
        const written = await writeProviderConfig(models)
        const credentialSink = await writeCredential(CREDENTIAL_REF, key)

        return sendJson(res, 200, {
          ok: true,
          provider: PROVIDER_ID,
          credentialRef: CREDENTIAL_REF,
          credentialSink,
          maskedKey: maskKey(key),
          token: { name: token.name, remain: token.remain, allocated: token.allocated, expiresAt: token.expiresAt },
          models,
          configFile: written.file,
          configChanged: written.changed,
        })
      }

      return sendJson(res, 404, { ok: false, error: `未知接口 ${method} ${route}` })
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (status >= 500) console.error('[dsh-aizhiye]', error)
      return sendJson(res, status, { ok: false, error: error?.message ?? String(error) })
    }
  }
}

export function apply(ctx) {
  // 两条注入分开：webServer 是硬依赖（没有它插件无事可做），credentials 是
  // 增强（拿不到就写文件）。合成一条会让未装凭据服务的人连侧栏入口都没有。
  ctx.inject(['credentials'], credCtx => {
    credentialsService = credCtx.credentials
    return () => { credentialsService = null }
  })
  ctx.inject(['webServer'], webCtx => {
    const dispose = webCtx.webServer.register({ kind: 'prefix', path: PREFIX, handler: createHandler() })
    return typeof dispose === 'function' ? dispose : undefined
  })
}

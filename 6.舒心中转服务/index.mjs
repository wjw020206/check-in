import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, rmdir } from 'node:fs/promises'
import { posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import nodemailer from 'nodemailer'
import SftpClient from 'ssh2-sftp-client'

const SITE_ORIGIN = 'https://shuxin79.top'
const REFRESH_URL = `${SITE_ORIGIN}/api/v1/auth/refresh`
const CHECKIN_URL = `${SITE_ORIGIN}/api/v1/daily-checkin/claim`
const DRAW_URL = `${SITE_ORIGIN}/api/v1/daily-checkin/draw`
const DEFAULT_TOKEN_FILE = fileURLToPath(new URL('./refresh-token.txt', import.meta.url))
const LOCAL_FILES = {
  mkdir: (path) => mkdir(path, { mode: 0o700 }),
  read: (path) => readFile(path, 'utf8'),
  prepare: async (path) => {
    const file = await open(path, 'wx', 0o600)
    await file.close()
  },
  write: async (path, value) => {
    const file = await open(path, 'r+')
    try {
      await file.writeFile(value, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
  },
  rename,
  cleanup: async (dir, path) => {
    await rm(path, { force: true })
    await rmdir(dir)
  },
}

const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_SMTP_PORT = 465
const DEFAULT_SMTP_SECURE = true
const DEFAULT_MAIL_SUBJECT_PREFIX = '舒心中转服务每日任务失败'
const DEFAULT_SMTP_CONNECTION_TIMEOUT_MS = 10000
const DEFAULT_SMTP_GREETING_TIMEOUT_MS = 10000
const DEFAULT_SMTP_SOCKET_TIMEOUT_MS = 15000

/**
 * 返回第一个非空值。
 *
 * @param {...unknown} values - 待检查的值列表。
 * @returns {string} 第一个非空字符串；如果都为空则返回空字符串。
 */
function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === undefined || value === null) {
      continue
    }
    const text = String(value).trim()
    if (text) {
      return text
    }
  }
  return ''
}

function parseBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') {
    return defaultValue
  }

  const normalized = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) {
    return true
  }
  if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) {
    return false
  }
  return defaultValue
}

function getConfig(event = {}) {
  return {
    tokenFile: firstNonEmpty(process.env.SHUXIN_REFRESH_TOKEN_FILE),
    sftp: {
      host: firstNonEmpty(process.env.SHUXIN_SFTP_HOST),
      port: Number(firstNonEmpty(process.env.SHUXIN_SFTP_PORT) || 22),
      username: firstNonEmpty(process.env.SHUXIN_SFTP_USERNAME),
      password: process.env.SHUXIN_SFTP_PASSWORD,
      fingerprint: firstNonEmpty(process.env.SHUXIN_SFTP_HOST_FINGERPRINT),
    },
    timeoutMs: Number(firstNonEmpty(event.timeoutMs) || DEFAULT_TIMEOUT_MS),
    mail: {
      enabled: true,
      host: firstNonEmpty(event.smtpHost, process.env.SMTP_HOST),
      port: Number(firstNonEmpty(event.smtpPort) || DEFAULT_SMTP_PORT),
      secure: parseBoolean(firstNonEmpty(event.smtpSecure), DEFAULT_SMTP_SECURE),
      user: firstNonEmpty(event.smtpUser, process.env.SMTP_USER),
      pass: firstNonEmpty(event.smtpPass, process.env.SMTP_PASS),
      from: firstNonEmpty(event.mailFrom, process.env.MAIL_FROM),
      to: firstNonEmpty(event.mailTo, process.env.MAIL_TO),
      subjectPrefix: firstNonEmpty(
        event.mailSubjectPrefix,
        DEFAULT_MAIL_SUBJECT_PREFIX,
      ),
    },
  }
}

function tryParseJson(text) {
  if (!text) {
    return null
  }

  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function splitRecipients(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function buildFailureResult(stage, message, extra = {}) {
  return {
    success: false,
    stage,
    message,
    ...extra,
  }
}

function buildMailSubject(config, result) {
  const statusPart = result?.status ? ` [HTTP ${result.status}]` : ''
  return `${config.mail.subjectPrefix}${statusPart}`
}

function buildMailText(result, context) {
  const lines = [
    result.stage === 'draw' ? '签到成功，抽奖失败。' : '舒心中转服务自动签到失败。',
    '',
    `时间: ${formatLocalTime(new Date())}`,
    `阶段: ${result.stage || ''}`,
    `消息: ${result.message || ''}`,
    `HTTP 状态: ${result.status || ''}`,
    `状态文本: ${result.statusText || ''}`,
    `请求 ID: ${context.request_id || context.requestId || ''}`,
    `Node: ${process.version}`,
    '',
    '响应内容:',
    formatError(result.response ?? result.message ?? '未知错误'),
  ]

  return lines.join('\n')
}

/**
 * 在签到失败时发送邮件提醒。
 *
 * @param {ReturnType<typeof getConfig>} config - 当前运行配置。
 * @param {Record<string, unknown>} result - 当前失败结果对象。
 * @param {Record<string, unknown>} [context={}] - 云函数上下文。
 * @returns {Promise<Record<string, unknown>>} 邮件发送结果。
 */
async function sendFailureEmail(config, result, context = {}) {
  if (!config.mail.enabled) {
    return {
      attempted: false,
      sent: false,
      reason: '邮件通知未启用。',
    }
  }

  const recipients = splitRecipients(config.mail.to)
  if (
    !config.mail.host ||
    !config.mail.user ||
    !config.mail.pass ||
    !config.mail.from ||
    recipients.length === 0
  ) {
    return {
      attempted: false,
      sent: false,
      reason:
        '未配置邮件通知。请设置 SMTP_HOST、SMTP_USER、SMTP_PASS、MAIL_FROM、MAIL_TO。',
    }
  }

  const transporter = nodemailer.createTransport({
    host: config.mail.host,
    port: config.mail.port,
    secure: config.mail.secure,
    connectionTimeout: DEFAULT_SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: DEFAULT_SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: DEFAULT_SMTP_SOCKET_TIMEOUT_MS,
    auth: {
      user: config.mail.user,
      pass: config.mail.pass,
    },
  })

  try {
    const info = await transporter.sendMail({
      from: config.mail.from,
      to: recipients.join(','),
      subject: `[舒心中转服务] ${buildMailSubject(config, result)} at ${formatLocalTime(new Date())}`,
      text: buildMailText(result, context),
    })

    return {
      attempted: true,
      sent: true,
      messageId: info.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
    }
  } catch (error) {
    console.error('send failure email exception', error)
    return {
      attempted: true,
      sent: false,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 统一处理失败结果，并附加邮件通知结果。
 *
 * @param {ReturnType<typeof getConfig>} config - 当前运行配置。
 * @param {Record<string, unknown>} result - 当前失败结果对象。
 * @param {Record<string, unknown>} [context={}] - 云函数上下文。
 * @returns {Promise<Record<string, unknown>>} 最终返回结果。
 */
async function finalizeFailure(config, result, context = {}) {
  const notification = await sendFailureEmail(config, result, context)
  return {
    ...result,
    notification,
  }
}

async function refreshAccessToken(refreshToken, timeoutMs) {
  let response
  let payload
  try {
    response = await fetch(REFRESH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Origin: SITE_ORIGIN,
        Referer: `${SITE_ORIGIN}/monitor`,
      },
      body: JSON.stringify({ refresh_token: refreshToken }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.ok) payload = await response.json()
  } catch {
    throw new Error('刷新请求失败或响应不是有效的 JSON。')
  }
  if (!response.ok) throw new Error(`刷新令牌失败（HTTP ${response.status}）。`)
  if (payload?.code !== 0) {
    throw new Error('刷新接口返回失败，请检查文件中的刷新令牌。')
  }
  return payload.data
}

async function refreshFromFile(config, files, tokenFile) {
  const lockDir = `${tokenFile}.lock`
  const pendingFile = `${lockDir}/refresh-token.txt`

  try {
    await files.mkdir(lockDir)
  } catch {
    return buildFailureResult('token_file', '无法锁定刷新令牌文件，请检查目录权限或是否已有任务持锁。')
  }

  let preservePending = false
  try {
    let refreshToken
    try {
      refreshToken = (await files.read(tokenFile)).trim()
      if (!/^[!-~]+$/.test(refreshToken)) {
        return buildFailureResult('token_file', '刷新令牌文件应只包含一行令牌原文。')
      }
      await files.prepare(pendingFile)
    } catch {
      return buildFailureResult('token_file', '无法读取刷新令牌文件或创建临时文件，请检查路径及权限。')
    }

    let data
    try {
      data = await refreshAccessToken(refreshToken, config.timeoutMs)
    } catch (error) {
      return buildFailureResult('refresh_token', error.message)
    }

    try {
      const nextToken = data?.refresh_token
      if (nextToken != null && (typeof nextToken !== 'string' || !/^[!-~]+$/.test(nextToken))) {
        return buildFailureResult('token_file', '刷新接口返回了无效的新刷新令牌。')
      }
      if (nextToken && nextToken !== refreshToken) {
        await files.write(pendingFile, `${nextToken}\n`)
        preservePending = true
        await files.rename(pendingFile, tokenFile)
        preservePending = false
      }
    } catch {
      return buildFailureResult('token_file', '无法保存新的刷新令牌，请检查文件及目录权限。')
    }

    const accessToken = data?.access_token
    if (typeof accessToken !== 'string' || !/^[!-~]+$/.test(accessToken)) {
      return buildFailureResult('refresh_token', '刷新接口未返回有效的 access_token。')
    }
    return { success: true, accessToken }
  } finally {
    if (!preservePending) {
      try {
        await files.cleanup(lockDir, pendingFile)
      } catch {
        console.error('无法清理刷新令牌文件的锁目录。')
      }
    }
  }
}

async function refreshWithConfiguredStorage(config) {
  const { sftp, tokenFile } = config
  const { host, port, username, password, fingerprint } = sftp
  if (!host && !username && !password && !fingerprint && !process.env.SHUXIN_SFTP_PORT) {
    return refreshFromFile(config, LOCAL_FILES, resolve(tokenFile || DEFAULT_TOKEN_FILE))
  }

  if (!host || !username || !password || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)
      || !Number.isInteger(port) || port < 1 || port > 65535 || !posix.isAbsolute(tokenFile)) {
    return buildFailureResult('validate_config', '请检查 SFTP 地址、端口、账号、密码、主机指纹和远程文件绝对路径。')
  }

  const client = new SftpClient()
  try {
    await client.connect({
      host,
      port,
      username,
      password,
      readyTimeout: config.timeoutMs,
      algorithms: { serverHostKey: ['ssh-ed25519'] },
      hostVerifier: (key) => {
        const digest = createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
        return `SHA256:${digest}` === fingerprint
      },
    })

    const files = {
      mkdir: (path) => client.mkdir(path),
      read: async (path) => (await client.get(path)).toString('utf8'),
      prepare: (path) => client.put(Buffer.alloc(0), path, {
        writeStreamOptions: { flags: 'wx', mode: 0o600 },
      }),
      write: (path, value) => client.put(Buffer.from(value, 'utf8'), path, {
        writeStreamOptions: { flags: 'w', mode: 0o600 },
      }),
      rename: (source, target) => client.posixRename(source, target),
      cleanup: (dir) => client.rmdir(dir, true),
    }
    return await refreshFromFile(config, files, tokenFile)
  } catch {
    return buildFailureResult('sftp', 'SFTP 连接或会话失败，请检查公网连通性、账号密码及主机指纹。')
  } finally {
    await client.end().catch(() => console.error('无法正常关闭 SFTP 会话。'))
  }
}

async function postDailyAction(url, accessToken, timeoutMs) {
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh',
    Authorization: `Bearer ${accessToken}`,
    Origin: SITE_ORIGIN,
    Referer: `${SITE_ORIGIN}/daily-checkin`,
  }

  let response
  let responseText = ''

  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    responseText = await response.text()
  } catch (error) {
    return buildFailureResult('request_failed', error instanceof Error ? error.message : String(error))
  }

  const payload = tryParseJson(responseText)
  return {
    success: response.ok && payload?.code === 0,
    stage: 'completed',
    status: response.status,
    statusText: response.statusText,
    response: payload ?? responseText,
  }
}

/**
 * 腾讯云函数入口。
 *
 * 负责读取配置、依次签到和抽奖，并在失败时触发邮件提醒。
 *
 * @param {Record<string, unknown>} [event={}] - 云函数事件参数。
 * @param {Record<string, unknown>} [context={}] - 云函数上下文。
 * @returns {Promise<Record<string, unknown>>} 签到执行结果。
 */
export const main_handler = async (event = {}, context = {}) => {
  const config = getConfig(event)

  const refresh = await refreshWithConfiguredStorage(config)
  if (!refresh.success) {
    return finalizeFailure(config, refresh, context)
  }
  const { accessToken } = refresh

  const checkin = await postDailyAction(CHECKIN_URL, accessToken, config.timeoutMs)
  checkin.alreadyChecked = checkin.success && checkin.response?.data?.repeated === true
  if (!checkin.success) {
    return finalizeFailure(config, { ...checkin, stage: 'checkin' }, context)
  }

  const draw = await postDailyAction(DRAW_URL, accessToken, config.timeoutMs)
  draw.alreadyDrawn = draw.success && draw.response?.data?.repeated === true
  if (!draw.success) {
    return finalizeFailure(config, { ...draw, stage: 'draw', checkin, draw }, context)
  }

  const result = { ...checkin, draw }
  console.log('签到及抽奖完成', result)
  return result
}

/**
 * 将时间格式化为本地字符串。
 *
 * @param {Date} date - 时间对象。
 * @returns {string} `YYYY-MM-DD HH:mm:ss` 格式的时间字符串。
 */
function formatLocalTime(date) {
  const pad = (value, length = 2) => String(value).padStart(length, '0')

  return [
    date.getFullYear(),
    '-',
    pad(date.getMonth() + 1),
    '-',
    pad(date.getDate()),
    ' ',
    pad(date.getHours()),
    ':',
    pad(date.getMinutes()),
    ':',
    pad(date.getSeconds()),
  ].join('')
}

/**
 * 统一格式化错误对象，尽量保留堆栈和底层原因。
 *
 * @param {unknown} error - 任意错误对象或文本。
 * @returns {string} 可用于日志或邮件正文的错误描述。
 */
function formatError(error) {
  if (!(error instanceof Error)) {
    if (typeof error === 'string') {
      return error
    }

    try {
      return JSON.stringify(error || {}, null, 2)
    } catch {
      return String(error)
    }
  }

  const parts = [error.stack || error.message]
  const cause = error.cause

  if (cause instanceof Error) {
    parts.push(`Caused by: ${cause.stack || cause.message}`)
  } else if (cause) {
    parts.push(`Caused by: ${String(cause)}`)
  }

  return parts.join('\n')
}

import nodemailer from 'nodemailer'

const DEFAULT_CHECKIN_URL = 'https://mxwljsq.com/user/checkin'
const ACCESS_REFRESH_PATH = '/api/v2/auth/jwt_token/jwt_access_refresh'
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0'
const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_SMTP_PORT = 465
const DEFAULT_SMTP_SECURE = true
const DEFAULT_MAIL_SUBJECT_PREFIX = '猫熊签到失败'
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

/**
 * 根据事件参数或环境变量构造 Cookie 请求头。
 *
 * @param {Record<string, unknown>} event - 云函数事件参数。
 * @returns {string} 可直接用于请求头的 Cookie 字符串。
 */
function buildCookieHeader(event) {
  return firstNonEmpty(event?.cookie, process.env.PANDA_COOKIE)
}

/**
 * 汇总签到和邮件通知所需配置。
 *
 * @param {Record<string, unknown>} [event={}] - 云函数事件参数。
 * @returns {{
 *   checkinUrl: string,
 *   trustedCheckinUrl: string,
 *   userId: string,
 *   cookie: string,
 *   refreshToken: string,
 *   timeoutMs: number,
 *   mail: {
 *     enabled: boolean,
 *     host: string,
 *     port: number,
 *     secure: boolean,
 *     user: string,
 *     pass: string,
 *     from: string,
 *     to: string,
 *     subjectPrefix: string,
 *   }
 * }} 归一化后的配置对象。
 */
function getConfig(event = {}) {
  const trustedCheckinUrl = firstNonEmpty(process.env.PANDA_CHECKIN_URL, DEFAULT_CHECKIN_URL)
  return {
    checkinUrl: firstNonEmpty(event.checkinUrl, trustedCheckinUrl),
    trustedCheckinUrl,
    userId: firstNonEmpty(event.uid),
    cookie: buildCookieHeader(event),
    refreshToken: firstNonEmpty(process.env.PANDA_REFRESH_TOKEN),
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

async function refreshAccessToken(origin, refreshToken, timeoutMs) {
  let response
  try {
    response = await fetch(new URL(ACCESS_REFRESH_PATH, origin).href, {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Content-Type': 'application/json',
        Origin: origin,
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({ refresh_token: refreshToken }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new Error('Access Token 刷新请求失败。')
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Access Token 刷新失败（HTTP ${response.status}），请检查 Refresh Token 是否有效。`)
  }

  const payload = await response.json().catch(() => null)
  const accessToken = payload?.result?.access_token
  if (payload?.is_success !== true || typeof accessToken !== 'string' || !/^[!-~]+$/.test(accessToken)) {
    throw new Error('刷新接口未返回有效的 Access Token，请检查 Refresh Token 是否有效。')
  }
  return accessToken
}

function isAlreadyCheckedIn(payload) {
  const message = String(payload?.msg ?? payload?.message ?? '')
  return /已签到|已经签到|重复签到/.test(message)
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

function buildMailText(config, result, context) {
  const lines = [
    '猫熊自动签到失败。',
    '',
    `时间: ${formatLocalTime(new Date())}`,
    `阶段: ${result.stage || ''}`,
    `消息: ${result.message || ''}`,
    `HTTP 状态: ${result.status || ''}`,
    `状态文本: ${result.statusText || ''}`,
    `用户 ID: ${config.userId || ''}`,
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
      subject: `[猫熊] ${buildMailSubject(config, result)} at ${formatLocalTime(new Date())}`,
      text: buildMailText(config, result, context),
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

/**
 * 腾讯云函数入口。
 *
 * 负责读取配置、发起签到请求，并在失败时触发邮件提醒。
 *
 * @param {Record<string, unknown>} [event={}] - 云函数事件参数。
 * @param {Record<string, unknown>} [context={}] - 云函数上下文。
 * @returns {Promise<Record<string, unknown>>} 签到执行结果。
 */
export const main_handler = async (event = {}, context = {}) => {
  const config = getConfig(event)

  if (!config.cookie) {
    return finalizeFailure(
      config,
      buildFailureResult(
        'validate_config',
        '缺少登录 Cookie，请配置 PANDA_COOKIE，或在 event 中传入 cookie。',
      ),
      context,
    )
  }

  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(config.refreshToken)) {
    return finalizeFailure(
      config,
      buildFailureResult(
        'validate_config',
        '请在 PANDA_REFRESH_TOKEN 中填写完整的 Refresh Token，JWT 应包含以点分隔的三段。',
      ),
      context,
    )
  }

  let checkinUrl
  try {
    checkinUrl = new URL(config.checkinUrl)
    const trustedOrigin = new URL(config.trustedCheckinUrl).origin
    if (
      checkinUrl.protocol !== 'https:' ||
      checkinUrl.origin !== trustedOrigin ||
      checkinUrl.username ||
      checkinUrl.password
    ) {
      throw new Error('Invalid check-in origin')
    }
  } catch {
    return finalizeFailure(
      config,
      buildFailureResult('validate_config', '签到地址必须使用 HTTPS，并与配置的站点同源。'),
      context,
    )
  }

  let accessToken
  try {
    accessToken = await refreshAccessToken(checkinUrl.origin, config.refreshToken, config.timeoutMs)
  } catch (error) {
    return finalizeFailure(config, buildFailureResult('refresh_token', error.message), context)
  }

  const headers = {
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Authorization: `Bearer ${accessToken}`,
    Cookie: config.cookie,
    Origin: checkinUrl.origin,
    'User-Agent': USER_AGENT,
    'X-Requested-With': 'XMLHttpRequest',
  }

  console.log('checkin request prepared', {
    requestId: context.request_id || context.requestId || '',
    url: `${checkinUrl.origin}${checkinUrl.pathname}`,
    userId: config.userId,
    timeoutMs: config.timeoutMs,
    smtpHost: config.mail.host,
    mailTo: config.mail.to,
  })

  let response
  let responseText = ''

  try {
    response = await fetch(checkinUrl.href, {
      method: 'POST',
      headers,
      body: '',
      redirect: 'manual',
      signal: AbortSignal.timeout(config.timeoutMs),
    })
    responseText = await response.text()
  } catch (error) {
    console.error('checkin request failed', error)
    return finalizeFailure(
      config,
      buildFailureResult(
        'request_failed',
        error instanceof Error ? error.message : String(error),
      ),
      context,
    )
  }

  const payload = tryParseJson(responseText)
  const alreadyChecked = isAlreadyCheckedIn(payload)
  const success = response.ok && (payload?.ret === 1 || alreadyChecked)

  const result = {
    success,
    stage: 'completed',
    status: response.status,
    statusText: response.statusText,
    alreadyChecked,
    response: payload ?? responseText,
    ...(response.status === 401 && {
      message: '使用刷新后的 Access Token 签到仍返回 401，请检查 PANDA_COOKIE 和刷新凭证。',
    }),
  }

  if (success) {
    console.log('checkin completed', result)
    return result
  }

  console.error('checkin failed', result)
  return finalizeFailure(config, result, context)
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

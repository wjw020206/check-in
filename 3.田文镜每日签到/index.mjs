import nodemailer from 'nodemailer'

const CHECKIN_URL = 'https://xn--7dvn26a8jy.com/api/user/checkin'
const SITE_ORIGIN = 'https://xn--7dvn26a8jy.com'
const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_SMTP_PORT = 465
const DEFAULT_SMTP_SECURE = true
const DEFAULT_MAIL_SUBJECT_PREFIX = '田文镜签到失败'
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36'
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
 * 优先使用完整 Cookie；如果未提供，则退化为 session / cf_clearance 拼接。
 *
 * @param {Record<string, unknown>} event - 云函数事件参数。
 * @returns {string} 可直接用于请求头的 Cookie 字符串。
 */
function buildCookieHeader(event) {
  const rawCookie = firstNonEmpty(event?.cookie, process.env.TIANWENJING_COOKIE)
  if (rawCookie) {
    return rawCookie
  }

  const cookieParts = []
  const session = firstNonEmpty(event?.session, process.env.TIANWENJING_SESSION)
  const cfClearance = firstNonEmpty(
    event?.cfClearance,
    event?.cf_clearance,
    process.env.TIANWENJING_CF_CLEARANCE,
  )

  if (session) {
    cookieParts.push(`session=${session}`)
  }
  if (cfClearance) {
    cookieParts.push(`cf_clearance=${cfClearance}`)
  }

  return cookieParts.join('; ')
}

/**
 * 汇总签到和邮件通知所需配置。
 *
 * @param {Record<string, unknown>} [event={}] - 云函数事件参数。
 * @returns {{
 *   userId: string,
 *   cookie: string,
 *   userAgent: string,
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
  return {
    userId: firstNonEmpty(
      event.userId,
      event.newApiUser,
      process.env.TIANWENJING_USER_ID,
    ),
    cookie: buildCookieHeader(event),
    userAgent: firstNonEmpty(
      event.userAgent,
      process.env.TIANWENJING_USER_AGENT,
      DEFAULT_USER_AGENT,
    ),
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

function maskValue(value, start = 6, end = 4) {
  if (!value) {
    return ''
  }

  if (value.length <= start + end) {
    return `${value.slice(0, 2)}***`
  }

  return `${value.slice(0, start)}***${value.slice(-end)}`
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

function isAlreadyCheckedIn(payload) {
  const message = String(payload?.message ?? payload?.msg ?? '')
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
    '田文镜自动签到失败。',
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
      subject: `[田文镜] ${buildMailSubject(config, result)} at ${formatLocalTime(new Date())}`,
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

  if (!config.userId) {
    return finalizeFailure(
      config,
      buildFailureResult(
        'validate_config',
        '缺少用户 ID，请配置 TIANWENJING_USER_ID，或在 event 中传入 userId / newApiUser。',
      ),
      context,
    )
  }

  if (!config.cookie) {
    return finalizeFailure(
      config,
      buildFailureResult(
        'validate_config',
        '缺少登录 Cookie，请配置 TIANWENJING_COOKIE 或 TIANWENJING_SESSION，或在 event 中传入 cookie / session。',
      ),
      context,
    )
  }

  const headers = {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Cache-Control': 'no-store',
    Cookie: config.cookie,
    'New-Api-User': config.userId,
    Origin: SITE_ORIGIN,
    Referer: `${SITE_ORIGIN}/profile`,
    'User-Agent': config.userAgent,
  }

  console.log('checkin request prepared', {
    requestId: context.request_id || context.requestId || '',
    url: CHECKIN_URL,
    userId: config.userId,
    cookiePreview: maskValue(config.cookie),
    userAgentPreview: maskValue(config.userAgent, 18, 18),
    timeoutMs: config.timeoutMs,
    smtpHost: config.mail.host,
    mailTo: config.mail.to,
  })

  let response
  let responseText = ''

  try {
    response = await fetch(CHECKIN_URL, {
      method: 'POST',
      headers,
      body: '',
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
  const success = response.ok && (payload?.success === true || alreadyChecked)

  const result = {
    success,
    stage: 'completed',
    status: response.status,
    statusText: response.statusText,
    alreadyChecked,
    response: payload ?? responseText,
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

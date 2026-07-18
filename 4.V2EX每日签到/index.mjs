import nodemailer from 'nodemailer'

const SITE_ORIGIN = 'https://www.v2ex.com'
const DAILY_URL = `${SITE_ORIGIN}/mission/daily`
const REDEEM_URL = `${SITE_ORIGIN}/mission/daily/redeem`
const BALANCE_URL = `${SITE_ORIGIN}/balance`
const DEFAULT_TIMEOUT_MS = 20000
const MAX_RETRY = 3
const RETRY_DELAY_MS = 3000
const DEFAULT_SMTP_PORT = 465
const DEFAULT_SMTP_SECURE = true
const DEFAULT_MAIL_SUBJECT_PREFIX = 'V2EX签到失败'
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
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
 * 汇总签到和邮件通知所需配置。
 *
 * @param {Record<string, unknown>} [event={}] - 云函数事件参数。
 * @returns {{
 *   cookie: string,
 *   username: string,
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
    cookie: firstNonEmpty(event.cookie, process.env.V2EX_COOKIE),
    username: firstNonEmpty(event.username, process.env.V2EX_USERNAME),
    userAgent: firstNonEmpty(
      event.userAgent,
      process.env.V2EX_USER_AGENT,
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
    'V2EX自动签到失败。',
    '',
    `时间: ${formatLocalTime(new Date())}`,
    `阶段: ${result.stage || ''}`,
    `消息: ${result.message || ''}`,
    `HTTP 状态: ${result.status || ''}`,
    `状态文本: ${result.statusText || ''}`,
    `账号: ${config.username || ''}`,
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
      subject: `[V2EX] ${buildMailSubject(config, result)} at ${formatLocalTime(new Date())}`,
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

function buildHeaders(config, extra = {}) {
  return {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Cache-Control': 'no-cache',
    Cookie: config.cookie,
    Pragma: 'no-cache',
    Referer: SITE_ORIGIN,
    'User-Agent': config.userAgent,
    ...extra,
  }
}

function resolveV2exUrl(inputUrl) {
  const resolved = new URL(inputUrl, SITE_ORIGIN)
  if (resolved.origin !== SITE_ORIGIN) {
    throw new Error(`拒绝向非 V2EX 源发送 Cookie: ${resolved.origin}`)
  }
  return resolved
}

async function fetchV2exText(inputUrl, config, extraHeaders = {}, redirects = 0) {
  const target = resolveV2exUrl(inputUrl)
  const response = await fetch(target, {
    method: 'GET',
    headers: buildHeaders(config, extraHeaders),
    redirect: 'manual',
    signal: AbortSignal.timeout(config.timeoutMs),
  })

  if (
    [301, 302, 303, 307, 308].includes(response.status) &&
    response.headers.has('location') &&
    redirects < 3
  ) {
    return fetchV2exText(
      new URL(response.headers.get('location'), target).toString(),
      config,
      extraHeaders,
      redirects + 1,
    )
  }

  return {
    status: response.status,
    statusText: response.statusText,
    url: response.url || target.toString(),
    body: await response.text(),
  }
}

function parseLoginStatus(html, finalUrl = '') {
  if (!html) {
    return { loggedIn: false }
  }

  if (
    finalUrl.includes('/signin') ||
    html.includes('你要查看的页面需要先登录') ||
    html.includes('需要先登录')
  ) {
    return { loggedIn: false }
  }

  return { loggedIn: true }
}

function parseDailyInfo(html, finalUrl = '') {
  const status = parseLoginStatus(html, finalUrl)
  if (!status.loggedIn) {
    return {
      loggedIn: false,
      alreadyChecked: false,
      once: '',
      days: '',
      message: 'Cookie 已失效或未登录。',
    }
  }

  const days = (html.match(/已连续登录\s*(\d+)\s*天/) || [])[1] || ''
  const alreadyChecked = html.includes('每日登录奖励已领取')
  const once = (html.match(/\/mission\/daily\/redeem\?once=(\d+)/) || [])[1] || ''

  return {
    loggedIn: true,
    alreadyChecked,
    once,
    days,
    message: alreadyChecked ? '今日已签到。' : '',
  }
}

function parseRedeemMessage(html) {
  if (!html) {
    return ''
  }
  if (html.includes('已成功领取每日登录奖励')) {
    return '已成功领取每日登录奖励。'
  }
  if (html.includes('每日登录奖励已领取')) {
    return '每日登录奖励已领取。'
  }
  if (html.includes('需要先登录')) {
    return 'Cookie 已失效或未登录。'
  }
  return ''
}

function formatBalance(html) {
  if (!html) {
    return ''
  }

  const block = (html.match(/balance_area bigger[\s\S]*?<\/div>/) || [])[0]
  if (!block) {
    return ''
  }

  const parts = []
  const coinPattern = /(\d+)\s+<img[^>]+alt="([A-Z])"/g
  let match
  while ((match = coinPattern.exec(block)) !== null) {
    if (match[2] === 'G') {
      parts.push(`${match[1]} 金币`)
    }
    if (match[2] === 'S') {
      parts.push(`${match[1]} 银币`)
    }
    if (match[2] === 'B') {
      parts.push(`${match[1]} 铜币`)
    }
  }

  return parts.join(', ')
}

async function queryBalance(config) {
  try {
    const response = await fetchV2exText(BALANCE_URL, config, {
      Referer: DAILY_URL,
    })
    return formatBalance(response.body)
  } catch (error) {
    console.error('query balance failed', error)
    return ''
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function runCheckin(config, attempt = 0) {
  const dailyResponse = await fetchV2exText(DAILY_URL, config)
  const dailyInfo = parseDailyInfo(dailyResponse.body, dailyResponse.url)

  if (!dailyInfo.loggedIn) {
    return buildFailureResult('validate_cookie', dailyInfo.message, {
      status: dailyResponse.status,
      statusText: dailyResponse.statusText,
      response: {
        url: dailyResponse.url,
        message: dailyInfo.message,
      },
    })
  }

  if (dailyInfo.alreadyChecked) {
    return {
      success: true,
      stage: 'completed',
      status: dailyResponse.status,
      statusText: dailyResponse.statusText,
      alreadyChecked: true,
      days: dailyInfo.days,
      balance: await queryBalance(config),
      response: {
        url: dailyResponse.url,
        message: dailyInfo.message,
      },
    }
  }

  if (!dailyInfo.once) {
    if (attempt + 1 < MAX_RETRY) {
      await sleep(RETRY_DELAY_MS)
      return runCheckin(config, attempt + 1)
    }

    return buildFailureResult('parse_once', '未找到 V2EX 签到 once 码。', {
      status: dailyResponse.status,
      statusText: dailyResponse.statusText,
      response: {
        url: dailyResponse.url,
        htmlPreview: dailyResponse.body.slice(0, 500),
      },
    })
  }

  const redeemResponse = await fetchV2exText(
    `${REDEEM_URL}?once=${encodeURIComponent(dailyInfo.once)}`,
    config,
    {
      Referer: DAILY_URL,
    },
  )
  const redeemMessage = parseRedeemMessage(redeemResponse.body)
  const confirmationResponse = await fetchV2exText(DAILY_URL, config)
  const confirmationInfo = parseDailyInfo(
    confirmationResponse.body,
    confirmationResponse.url,
  )
  const success =
    redeemResponse.status >= 200 &&
    redeemResponse.status < 300 &&
    (redeemMessage || confirmationInfo.alreadyChecked)

  if (success) {
    return {
      success: true,
      stage: 'completed',
      status: redeemResponse.status,
      statusText: redeemResponse.statusText,
      alreadyChecked: false,
      days: confirmationInfo.days || dailyInfo.days,
      balance: await queryBalance(config),
      response: {
        dailyUrl: dailyResponse.url,
        redeemUrl: redeemResponse.url,
        message: redeemMessage || '签到成功。',
      },
    }
  }

  return buildFailureResult('redeem', redeemMessage || 'V2EX 签到请求未确认成功。', {
    status: redeemResponse.status,
    statusText: redeemResponse.statusText,
    response: {
      dailyUrl: dailyResponse.url,
      redeemUrl: redeemResponse.url,
      confirmUrl: confirmationResponse.url,
      redeemMessage,
      confirmationAlreadyChecked: confirmationInfo.alreadyChecked,
      htmlPreview: redeemResponse.body.slice(0, 500),
    },
  })
}

async function runCheckinWithNetworkRetry(config, attempt = 0) {
  try {
    return await runCheckin(config)
  } catch (error) {
    if (attempt + 1 < MAX_RETRY) {
      console.error('checkin network error, retrying', error)
      await sleep(RETRY_DELAY_MS)
      return runCheckinWithNetworkRetry(config, attempt + 1)
    }

    throw error
  }
}

/**
 * 腾讯云函数入口。
 *
 * 负责读取配置、发起 V2EX 签到请求，并在失败时触发邮件提醒。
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
        '缺少登录 Cookie，请配置 V2EX_COOKIE，或在 event 中传入 cookie。',
      ),
      context,
    )
  }

  console.log('checkin request prepared', {
    requestId: context.request_id || context.requestId || '',
    url: DAILY_URL,
    username: config.username,
    cookiePreview: maskValue(config.cookie),
    userAgentPreview: maskValue(config.userAgent, 18, 18),
    timeoutMs: config.timeoutMs,
    smtpHost: config.mail.host,
    mailTo: config.mail.to,
  })

  let result
  try {
    result = await runCheckinWithNetworkRetry(config)
  } catch (error) {
    console.error('checkin request failed', error)
    result = buildFailureResult(
      'request_failed',
      error instanceof Error ? error.message : String(error),
    )
  }

  if (result.success) {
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

import COS from 'cos-nodejs-sdk-v5'
import nodemailer from 'nodemailer'

const SITE_ORIGIN = 'https://shuxin79.top'
const REFRESH_URL = `${SITE_ORIGIN}/api/v1/auth/refresh`
const CHECKIN_URL = `${SITE_ORIGIN}/api/v1/daily-checkin/claim`
const DRAW_URL = `${SITE_ORIGIN}/api/v1/daily-checkin/draw`
const DEFAULT_TOKEN_KEY = 'shuxin/refresh-token.txt'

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
    cos: {
      secretId: firstNonEmpty(process.env.COS_SECRET_ID),
      secretKey: firstNonEmpty(process.env.COS_SECRET_KEY),
      bucket: firstNonEmpty(process.env.COS_BUCKET),
      region: firstNonEmpty(process.env.COS_REGION),
      key: firstNonEmpty(process.env.COS_KEY, DEFAULT_TOKEN_KEY),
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

async function refreshFromCos(config) {
  const { secretId, secretKey, bucket, region, key } = config.cos
  if (!secretId || !secretKey || !/^[a-z0-9-]+-\d+$/.test(bucket)
      || !/^[a-z0-9-]+$/.test(region) || key.startsWith('/') || key.endsWith('/')) {
    return buildFailureResult('validate_config', '请检查 COS_SECRET_ID、COS_SECRET_KEY、COS_BUCKET、COS_REGION 和 COS_KEY。')
  }

  const client = new COS({ SecretId: secretId, SecretKey: secretKey, Timeout: config.timeoutMs })
  const tokenObject = { Bucket: bucket, Region: region, Key: key }
  const lockObject = { ...tokenObject, Key: `${key}.lock` }
  const privateText = { ACL: 'private', ContentType: 'text/plain; charset=utf-8', CacheControl: 'no-store' }

  try {
    await client.putObject({
      ...lockObject,
      ...privateText,
      Body: Buffer.alloc(0),
      Headers: { 'x-cos-forbid-overwrite': 'true' },
    })
  } catch (error) {
    const message = error.statusCode === 409
      ? 'COS 中已有刷新令牌锁，请检查是否有任务在运行或有上次保存失败留下的锁。'
      : '无法创建 COS 刷新令牌锁，请检查存储桶配置、写入权限和网络。'
    return buildFailureResult('token_file', message)
  }

  let preserveLock = false
  try {
    let refreshToken
    try {
      const { Body } = await client.getObject(tokenObject)
      refreshToken = Body.toString('utf8').trim()
    } catch (error) {
      const status = error?.statusCode
      const errorCode = firstNonEmpty(error?.error?.Code, error?.code)
      const cosCode = /^[A-Za-z0-9_]{1,80}$/.test(errorCode) ? errorCode : undefined
      const requestId = firstNonEmpty(error?.headers?.['x-cos-request-id'])
      const cosRequestId = /^[A-Za-z0-9_=-]{1,120}$/.test(requestId) ? requestId : undefined
      let hint = '请检查对象路径、读取权限和网络。'
      if (status === 404) {
        hint = '请确认文件已上传到配置的存储桶和对象路径，路径区分大小写。'
      } else if (status === 401 || status === 403) {
        hint = '请检查 COS 凭据和目标对象的 cos:GetObject 权限。'
      } else if (!status && cosCode) {
        hint = '请检查云函数到 COS 的网络连接和超时配置。'
      }
      const codeLabel = cosCode ? `（${cosCode}）` : ''
      return buildFailureResult('token_file', `无法读取 COS 刷新令牌 ${bucket}/${key}${codeLabel}。${hint}`, {
        status,
        cosCode,
        cosRequestId,
      })
    }
    if (!/^[!-~]+$/.test(refreshToken)) {
      return buildFailureResult('token_file', 'COS 刷新令牌文件应只包含一行令牌原文。')
    }

    let data
    try {
      data = await refreshAccessToken(refreshToken, config.timeoutMs)
    } catch (error) {
      return buildFailureResult('refresh_token', error.message)
    }

    const nextToken = data?.refresh_token
    if (nextToken != null && (typeof nextToken !== 'string' || !/^[!-~]+$/.test(nextToken))) {
      return buildFailureResult('token_file', '刷新接口返回了无效的新刷新令牌。')
    }
    if (nextToken && nextToken !== refreshToken) {
      const update = { ...privateText, Body: Buffer.from(`${nextToken}\n`, 'utf8') }
      // 新令牌先写入锁对象，正式对象更新失败时可从锁对象恢复。
      preserveLock = true
      try {
        await client.putObject({ ...lockObject, ...update })
        await client.putObject({ ...tokenObject, ...update })
      } catch {
        return buildFailureResult('token_file', '无法保存新的刷新令牌，已保留 COS 锁。请检查锁中是否有可恢复的令牌。')
      }
      preserveLock = false
    }

    const accessToken = data?.access_token
    if (typeof accessToken !== 'string' || !/^[!-~]+$/.test(accessToken)) {
      return buildFailureResult('refresh_token', '刷新接口未返回有效的 access_token。')
    }
    return { success: true, accessToken }
  } finally {
    if (!preserveLock) {
      try {
        await client.deleteObject(lockObject)
      } catch {
        console.error('无法删除 COS 刷新令牌锁，请检查删除权限和网络。')
      }
    }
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

  const refresh = await refreshFromCos(config)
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

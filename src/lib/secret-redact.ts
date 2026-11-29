/**
 * 凭证类字符串的脱敏。
 *
 * 为什么要单独一个模块：脱敏规则原先长在 `qq-admin.ts` 里（`redactQqLog`），
 * 装配回执的 `warnings` 是第二个需要它的出口。规则复制两份迟早会漂——
 * 一份改了另一份没改，泄漏就出在没改的那条路上。所以把凭证相关的六条规则
 * 收到这里，`redactQqLog` 只保留 QQ 特有的「长数字当号打码」那一步。
 *
 * 口径：**只打「结构上像凭证」的东西**（Bearer / sk- / 长十六进制 / 键值对 / URL 参数 / 管理头），
 * 不做「看起来像密钥」的宽泛猜测——那会把正常文本打成马赛克，反而让人不敢用日志。
 */

const SECRET_PAIR =
  /((?:access[_-]?token|token|api[_-]?key|client[_-]?secret|secret|password|cookie|authorization)["']?\s*[:=]\s*["']?)(?!Bearer\b)([^\s,"'}&]+)/gi
/** 48 位十六进制这类长令牌（capability token 就是 64 位 hex，取 32 位以上都算）。 */
const LONG_HEX = /\b[0-9a-f]{32,}\b/gi
/** 管理令牌的请求头名；值不许留在任何出口里。 */
const ADMIN_HEADER = /\b(x-psyche-admin(?:-session)?)\b\s*[:=]?\s*[^\s,"'}]+/gi
/** `sk-` 开头的密钥串（不少 SDK 的形态）。 */
const SK_KEY = /\bsk-[A-Za-z0-9._-]{6,}\b/gi
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi
const URL_SECRET = /([?&](?:access_token|token|key|secret)=)[^&\s"'<>]+/gi

/** 打码凭证类片段；正常文本原样返回。 */
export function redactSecrets(text: string): string {
  let out = String(text)
  out = out.replace(BEARER, 'Bearer ***')
  out = out.replace(URL_SECRET, '$1***')
  out = out.replace(SECRET_PAIR, '$1***')
  out = out.replace(LONG_HEX, '***')
  out = out.replace(SK_KEY, '***')
  out = out.replace(ADMIN_HEADER, '$1=***')
  return out
}

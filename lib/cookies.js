/**
 * 控制台 Cookie 的纯函数工具。
 *
 * 只做三件事：解析 `name=value; name=value`、合并 `Set-Cookie`、把结果重新拼成
 * 一个可以放进请求头的字符串。没有网络、没有磁盘，方便在 Node 里直接单测。
 *
 * 安全边界：
 * - 只接受域名与请求 host 匹配的 `Set-Cookie`；
 * - 拒绝控制字符、超长 name/value、非法 cookie-name；
 * - `Max-Age=0` / 已过期的 `Expires` 只删除同名 Cookie，不清空其它 Cookie；
 * - 永远不把 Cookie 写进日志或状态文件。
 *
 * @module dsh-balance-card/cookies
 */

/** Cookie 名允许的字符（RFC 6265 token）。 */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u
/** Cookie 值里不允许出现控制字符（引号、等号、逗号在真实控制台里都可能出现）。 */
const COOKIE_VALUE_BAD = /[\u0000-\u001f\u007f]/u

/**
 * 解析 Cookie 头。
 * @param value - `name=value; name2=value2`。
 * @returns `{ name, value }[]`；非法片段被丢弃。
 */
export function parseCookieHeader(value) {
	if (typeof value !== 'string' || value.trim() === '') return []
	const entries = []
	for (const part of value.split(';')) {
		const trimmed = part.trim()
		if (trimmed === '') continue
		const at = trimmed.indexOf('=')
		if (at <= 0) continue
		const name = trimmed.slice(0, at).trim()
		const cookieValue = trimmed.slice(at + 1).trim()
		if (!COOKIE_NAME.test(name) || COOKIE_VALUE_BAD.test(cookieValue) || cookieValue.length > 8192) continue
		entries.push({ name, value: cookieValue })
	}
	return entries
}

/**
 * 把条目拼回 Cookie 头。
 * @param entries - `{ name, value }[]`。
 * @returns `name=value; name2=value2`。
 */
export function formatCookieHeader(entries) {
	return entries.map((entry) => `${entry.name}=${entry.value}`).join('; ')
}

/**
 * 判断 `Set-Cookie` 的 Domain 是否覆盖请求 host。
 * @param host - 请求 host（小写）。
 * @param domain - `Set-Cookie` 的 Domain 属性（可为空）。
 * @returns 是否接受。
 */
function domainAllowed(host, domain) {
	if (typeof domain !== 'string' || domain.trim() === '') return true
	const clean = domain.trim().toLowerCase().replace(/^\./u, '')
	if (clean === '') return false
	return host === clean || host.endsWith(`.${clean}`)
}

/**
 * 判断 `Set-Cookie` 的 Path 是否覆盖请求路径。
 * @param pathname - 请求路径。
 * @param path - `Set-Cookie` 的 Path 属性（可为空）。
 * @returns 是否接受。
 */
function pathAllowed(pathname, path) {
	if (typeof path !== 'string' || path === '' || path === '/') return true
	return pathname === path || pathname.startsWith(path.endsWith('/') ? path : `${path}/`)
}

/**
 * 解析一条 `Set-Cookie`。
 * @param raw - 单条响应头。
 * @param requestUrl - 请求 URL。
 * @param now - 当前毫秒时间。
 * @returns `{ name, value }` / `{ name, remove: true }` / undefined。
 */
function parseSetCookie(raw, requestUrl, now) {
	if (typeof raw !== 'string' || raw === '') return undefined
	const segments = raw.split(';')
	const pair = segments.shift()?.trim() ?? ''
	const at = pair.indexOf('=')
	if (at <= 0) return undefined
	const name = pair.slice(0, at).trim()
	const value = pair.slice(at + 1).trim()
	if (!COOKIE_NAME.test(name) || value.length > 8192 || COOKIE_VALUE_BAD.test(value)) return undefined
	let domain = ''
	let path = ''
	let maxAge
	let expires
	for (const segment of segments) {
		const trimmed = segment.trim()
		const eq = trimmed.indexOf('=')
		const key = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase()
		const val = eq === -1 ? '' : trimmed.slice(eq + 1).trim()
		if (key === 'domain') domain = val
		else if (key === 'path') path = val
		else if (key === 'max-age') maxAge = Number(val)
		else if (key === 'expires') expires = Date.parse(val)
	}
	const url = new URL(requestUrl)
	if (!domainAllowed(url.hostname.toLowerCase(), domain)) return undefined
	if (!pathAllowed(url.pathname, path)) return undefined
	if (Number.isFinite(maxAge) && maxAge <= 0) return { name, remove: true }
	if (Number.isFinite(expires) && expires <= now) return { name, remove: true }
	return { name, value }
}

/**
 * 把一组 `Set-Cookie` 合并进现有 Cookie 头。
 *
 * 同名 Cookie 用新值替换旧值；`Max-Age=0` / 过期只删除同名项；未知 Cookie 保留。
 * @param cookieHeader - 现有 Cookie 头。
 * @param setCookieHeaders - `Headers.getSetCookie()` 的数组。
 * @param requestUrl - 请求 URL（用于校验 Domain / Path）。
 * @param now - 当前毫秒时间（可注入测试）。
 * @returns `{ cookie, changed }`。
 */
export function mergeSetCookie(cookieHeader, setCookieHeaders, requestUrl, now = Date.now()) {
	let entries = parseCookieHeader(cookieHeader)
	if (!Array.isArray(setCookieHeaders) || setCookieHeaders.length === 0) {
		return { cookie: formatCookieHeader(entries), changed: false }
	}
	let changed = false
	for (const raw of setCookieHeaders) {
		const parsed = parseSetCookie(raw, requestUrl, now)
		if (parsed === undefined) continue
		const indices = []
		for (let index = 0; index < entries.length; index += 1) {
			if (entries[index].name === parsed.name) indices.push(index)
		}
		const before = indices.length === 0 ? undefined : entries[indices[0]].value
		if (parsed.remove === true) {
			if (indices.length > 0) {
				entries = entries.filter((entry) => entry.name !== parsed.name)
				changed = true
			}
			continue
		}
		if (before === parsed.value && indices.length === 1) continue
		const insertAt = indices[0] ?? entries.length
		entries = entries.filter((entry) => entry.name !== parsed.name)
		entries.splice(insertAt, 0, { name: parsed.name, value: parsed.value })
		changed = true
	}
	return { cookie: formatCookieHeader(entries), changed }
}

/**
 * 建一个请求级的 Cookie jar。
 *
 * 适配器把它传给 `requestJson`；响应到达后由 `requestJson` 调用 `capture`。
 * `original` 用于写回前的 compare-and-set：用户如果在这期间换了 Cookie，就不覆盖。
 * @param cookie - 当前保存的 Cookie 头。
 * @param now - 当前毫秒时间注入（测试用）。
 * @returns `{ original, cookie, changed, capture(setCookies, url) }`。
 */
export function createCookieJar(cookie, now = () => Date.now()) {
	const original = typeof cookie === 'string' ? cookie : ''
	let current = original
	let changed = false
	return {
		original,
		get cookie() {
			return current
		},
		get changed() {
			return changed
		},
		/**
		 * 合并一组响应 `Set-Cookie`。
		 * @param setCookies - `Headers.getSetCookie()` 的数组。
		 * @param url - 请求 URL。
		 * @returns 是否发生变化。
		 */
		capture(setCookies, url) {
			const merged = mergeSetCookie(current, setCookies, url, now())
			if (!merged.changed) return false
			current = merged.cookie
			changed = true
			return true
		},
	}
}

/**
 * 从 fetch Response 捕获 `Set-Cookie`（只在 2xx 时调用）。
 * @param jar - Cookie jar；没有时忽略。
 * @param response - fetch Response。
 * @param url - 请求 URL。
 * @returns 是否发生变化。
 */
export function captureResponseCookies(jar, response, url) {
	if (jar === undefined || jar === null || typeof jar.capture !== 'function') return false
	if (response === null || typeof response !== 'object') return false
	const headers = response.headers
	if (headers === null || typeof headers !== 'object' || typeof headers.getSetCookie !== 'function') return false
	try {
		const setCookies = headers.getSetCookie()
		if (!Array.isArray(setCookies) || setCookies.length === 0) return false
		return jar.capture(setCookies, url)
	} catch {
		// 读 Cookie 头失败不能把一次正常的余额读取变成网络错误。
		return false
	}
}
/**
 * 自定义余额接口 — 任意公网 HTTPS + JSON 路径（+ 可选一元算式）。
 *
 * 安全边界（§8.7）：默认只允许 HTTPS 公网地址、拒绝重定向、拒绝 `file:` /
 * `data:`；私有网段必须在高级设置里显式 `allowPrivate`。表达式只接受数字、
 * `value` 与四则运算，绝不执行任意代码。
 *
 * ## 认证方式
 *
 * `settings.authMode` 决定凭据怎么发（旧配置没有这个字段，按 `advanced.headerName`
 * 推断，见 `custom-config.js`）：
 * - `none`   —— 不带认证头；
 * - `bearer` —— `Authorization: Bearer <key>`；
 * - `cookie` —— `Cookie: <cookie>`，可交给 Cookie jar 观察轮换；
 * - `header` —— `<headerName>: <原样值>`，不加任何前缀。
 *
 * ## 明细字段
 *
 * `advanced.jsonPath` 取剩余量；再给 `totalPath` / `usedPath` / `resetPath` 就能
 * 画百分比与到期时间。三个都是可选的，全部缺省时与 1.x 行为一致：只有一个数字。
 * @module dsh-balance-card/vendors/custom
 */
import { VendorError } from '../errors.js'
import { requestJson } from '../net.js'
import { isoOf, makeReading, num } from '../parse.js'

/** 单位 → 读数类型。 */
const UNIT_KINDS = { 积分: 'credits', Tokens: 'tokens', 次: 'quota' }

/**
 * @param context - `{ credentials, settings, timeoutMs, signal, cookieJar }`。
 * @returns 金额/额度型读数。
 */
export async function query({ credentials, settings, timeoutMs, signal, cookieJar }) {
	const advanced = settings?.advanced ?? {}
	const endpoint = typeof advanced.endpoint === 'string' ? advanced.endpoint : ''
	if (endpoint === '') throw new VendorError('unconfigured', '请在高级设置里填写余额接口地址。')
	const headers = authHeaders(settings, credentials)
	const method = advanced.method === 'POST' ? 'POST' : 'GET'
	const body = method === 'POST' ? '{}' : undefined
	if (method === 'POST') headers['content-type'] = 'application/json'

	const payload = await requestJson(endpoint, {
		method,
		headers,
		body,
		timeoutMs,
		signal,
		cookieJar,
		allowPrivate: advanced.allowPrivate === true,
	})
	const path = typeof advanced.jsonPath === 'string' && advanced.jsonPath !== '' ? advanced.jsonPath : ''
	let raw = path === '' ? payload : pathValue(payload, path)
	if (raw !== null && typeof raw === 'object') raw = raw.balance ?? raw.amount ?? raw.remaining ?? raw.value
	let value = num(raw)
	if (value === undefined) {
		throw new VendorError('parse', `JSON 路径「${path || '(根)'}」没有取到数字。`)
	}
	if (typeof advanced.expression === 'string' && advanced.expression.trim() !== '') {
		value = evaluate(advanced.expression, value)
		if (value === undefined) throw new VendorError('parse', '算式没有算出有效数字。')
	}

	const total = num(pathValue(payload, stringOf(advanced.totalPath)))
	const used = num(pathValue(payload, stringOf(advanced.usedPath)))
	const resetsAt = isoOf(pathValue(payload, stringOf(advanced.resetPath)))
	// 明细路径没配时保持旧口径：total/used 为 null，百分比自然为空。
	const windowTotal = total === undefined ? (used !== undefined ? value + used : undefined) : total

	const unit = typeof settings?.unitOverride === 'string' && settings.unitOverride !== ''
		? settings.unitOverride
		: typeof advanced.unit === 'string' && advanced.unit !== ''
			? advanced.unit
			: '¥'
	const kind = UNIT_KINDS[unit] ?? 'currency'
	return makeReading({
		kind,
		unit,
		remaining: value,
		total: windowTotal,
		used,
		windows: [
			{
				id: 'balance',
				label: '余额',
				remaining: value,
				total: windowTotal,
				used,
				resetsAt,
				expiresAt: '',
				unlimited: false,
				note: '',
			},
		],
		primary: 'balance',
		note: '',
	})
}

/**
 * 按认证方式生成请求头。
 * @param settings - 该厂商的设置。
 * @param credentials - `{ key?, cookie? }`。
 * @returns 请求头对象。
 */
export function authHeaders(settings, credentials) {
	const headers = {}
	const advanced = settings?.advanced ?? {}
	const authMode = resolveAuthMode(settings)
	if (authMode === 'none') return headers
	const raw = authMode === 'cookie' ? credentials.cookie : credentials.key
	if (typeof raw !== 'string' || raw === '') return headers
	if (authMode === 'cookie') {
		headers.cookie = raw
		return headers
	}
	const headerName = typeof advanced.headerName === 'string' && advanced.headerName.trim() !== ''
		? advanced.headerName.trim()
		: 'Authorization'
	if (authMode === 'header' || headerName.toLowerCase() !== 'authorization') {
		headers[headerName] = raw
		return headers
	}
	headers[headerName] = `Bearer ${raw}`
	return headers
}

/**
 * 取认证方式；旧设置没有 `authMode` 时按头名推断，与 `custom-config.js` 保持一致。
 * @param settings - 该厂商的设置。
 * @returns 认证方式。
 */
function resolveAuthMode(settings) {
	const declared = settings?.authMode
	if (declared === 'none' || declared === 'bearer' || declared === 'cookie' || declared === 'header') return declared
	const header = settings?.advanced?.headerName
	if (typeof header === 'string') {
		const lower = header.trim().toLowerCase()
		if (lower === 'cookie') return 'cookie'
		if (lower !== '' && lower !== 'authorization') return 'header'
	}
	return 'bearer'
}

/** @param value - 候选。 @returns 非空字符串或空串。 */
function stringOf(value) {
	return typeof value === 'string' ? value : ''
}

/**
 * 按 `a.b[0].c` 取嵌套值。
 * @param root - 根对象。
 * @param path - 点/方括号路径。
 * @returns 取到的值，或 undefined。
 */
export function pathValue(root, path) {
	if (typeof path !== 'string' || path === '') return undefined
	const parts = []
	for (const match of path.matchAll(/([^.[\]]+)|\[(\d+)\]/gu)) {
		parts.push(match[2] !== undefined ? Number(match[2]) : match[1])
	}
	let current = root
	for (const part of parts) {
		if (current === null || current === undefined) return undefined
		current = current[part]
	}
	return current
}

/**
 * 一元算式：只允许 `value`、数字、四则运算与括号。
 * @param expression - 用户输入的算式。
 * @param value - 取到的原始数字。
 * @returns 结果或 undefined。
 */
export function evaluate(expression, value) {
	const cleaned = expression.trim()
	if (cleaned === '' || cleaned.length > 120) return undefined
	if (!/^[\d\s+\-*/().value]+$/u.test(cleaned)) return undefined
	if (/[^\s]*[+\-*/]\s*$/u.test(cleaned) || /^[+\-*/]/u.test(cleaned.replace(/^-/u, ''))) return undefined
	try {
		// 白名单已经排除标识符与语句，这里只计算一行算术。
		// eslint-disable-next-line no-new-func
		const fn = new Function('value', `"use strict"; return (${cleaned});`)
		const result = fn(value)
		return num(result)
	} catch {
		return undefined
	}
}
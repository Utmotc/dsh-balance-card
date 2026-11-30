/**
 * 自定义余额接口 — 由设置派生的「动态厂商」。
 *
 * 内置厂商写在 `registry.js` 的静态表里；自定义接口是用户数据，不能进静态表。
 * 这里把 `settings.vendors.<custom-*>` 投影成和静态表同构的描述对象，注册表、
 * 凭据、缓存、限流就都不需要知道「这家是内置还是自定义」。
 *
 * 约定：
 * - id 为 `custom` 的旧单例继续沿用凭据引用 `CUSTOM_BALANCE_KEY`，其余实例用
 *   `CUSTOM_BALANCE_KEY_<大写下划线>`，这样升级不会让已保存的 Cookie 失效。
 * - `authMode` 缺省时按 `advanced.headerName` 推断，兼容 1.x/2.1 只填端点与头名的老配置。
 * - 描述对象永远是纯数据：不读文件、不读凭据库，方便单测。
 * @module dsh-balance-card/custom-config
 */

/** 厂商 id 与设置文件一致的正则。 */
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u
/** DSH provider route 允许的字符（与添加限流规则时的校验一致）。 */
const ROUTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/** 认证方式。 */
export const AUTH_MODES = ['none', 'bearer', 'cookie', 'header']
/** 认证方式的中文名（浏览器面板与设置页共用）。 */
export const AUTH_LABELS = {
	none: '无需凭据',
	bearer: 'Bearer Key',
	cookie: 'Cookie',
	header: '自定义头',
}
/** 每种认证方式对应的凭据字段名。 */
export const AUTH_FIELDS = { bearer: 'key', cookie: 'cookie', header: 'key' }
/** 单位 → 读数类型。 */
const UNIT_KINDS = { 积分: 'credits', Tokens: 'tokens', 次: 'quota' }

/**
 * 是否是自定义厂商 id。
 * @param id - 厂商 id。
 * @returns 是否属于自定义分组。
 */
export function isCustomVendorId(id) {
	if (typeof id !== 'string' || !ID_RE.test(id)) return false
	return id === 'custom' || id.startsWith('custom-')
}

/**
 * 一个自定义厂商的凭据引用名。
 * @param id - 厂商 id。
 * @returns DSH 凭据库的引用名。
 */
export function credentialRefFor(id) {
	if (id === 'custom') return 'CUSTOM_BALANCE_KEY'
	return `CUSTOM_BALANCE_KEY_${String(id).replace(/-/gu, '_').toUpperCase()}`
}

/**
 * 校验一个 provider route / 限流路由前缀。
 * @param value - 候选值。
 * @returns 是否合法。
 */
export function isRouteName(value) {
	return typeof value === 'string' && ROUTE_RE.test(value.trim())
}

/**
 * 规范化路由列表：去空、去重（忽略大小写）、限量。
 * @param value - 候选数组或字符串。
 * @param limit - 最多保留几条。
 * @returns 规范化后的 route 数组。
 */
export function normalizeRoutes(value, limit = 8) {
	const source = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/u) : []
	const out = []
	const seen = new Set()
	for (const entry of source) {
		if (typeof entry !== 'string') continue
		const route = entry.trim()
		if (route === '' || !ROUTE_RE.test(route)) continue
		const key = route.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		out.push(route)
		if (out.length >= limit) break
	}
	return out
}

/**
 * 从设置推断认证方式。
 * @param vendorSettings - 该厂商的设置。
 * @returns 认证方式。
 */
export function inferAuthMode(vendorSettings) {
	const declared = vendorSettings?.authMode
	if (AUTH_MODES.includes(declared)) return declared
	const advanced = vendorSettings?.advanced ?? {}
	const header = typeof advanced.headerName === 'string' ? advanced.headerName.trim().toLowerCase() : ''
	if (header === 'cookie') return 'cookie'
	if (header !== '' && header !== 'authorization') return 'header'
	return 'bearer'
}

/**
 * 单位 → 显示定义（与静态表同构）。
 * @param unit - `advanced.unit`。
 * @returns `{ kind, unit, windows, primary }`。
 */
export function displayFor(unit) {
	const clean = typeof unit === 'string' && unit.trim() !== '' ? unit.trim() : '¥'
	return {
		kind: UNIT_KINDS[clean] ?? 'currency',
		unit: clean,
		windows: ['balance'],
		primary: 'balance',
	}
}

/**
 * 按认证方式生成凭据声明（复用内置厂商的形状）。
 * @param id - 厂商 id。
 * @param authMode - 认证方式。
 * @returns 凭据声明；`none` 时为 null。
 */
export function credentialFor(id, authMode) {
	if (authMode === 'none') return null
	const ref = credentialRefFor(id)
	if (authMode === 'cookie') {
		return {
			type: 'cookie',
			fields: [{ field: 'cookie', label: '控制台 Cookie', refs: [ref], secret: true, multiline: true }],
			hint: '只发给该接口的域名；留空时请求不带认证头。',
			renewal: {
				available: true,
				confirmed: false,
				note: '厂商是否轮换 Cookie 无法预知：可能成功，也可能不轮换。',
			},
		}
	}
	if (authMode === 'header') {
		return {
			type: 'custom',
			fields: [{ field: 'key', label: '请求头值', refs: [ref], secret: true, multiline: false }],
			hint: '把值原样放进指定的请求头，不加任何前缀。',
		}
	}
	return {
		type: 'api-key',
		fields: [{ field: 'key', label: 'API Key', refs: [ref], secret: true, multiline: false }],
		hint: '以 Authorization: Bearer 发送；留空会尝试复用关联厂商在 DSH 中已配置的 Key。',
	}
}

/**
 * 把设置里的自定义厂商投影成注册表条目。
 * @param id - 厂商 id。
 * @param settings - 整份设置（只读）。
 * @returns 注册表条目。
 */
export function customDescriptor(id, settings) {
	const vendorSettings = settings?.vendors?.[id] ?? {}
	const advanced = vendorSettings.advanced ?? {}
	const authMode = inferAuthMode(vendorSettings)
	const endpoint = typeof advanced.endpoint === 'string' ? advanced.endpoint.trim() : ''
	const label = cleanLabel(vendorSettings.label) ?? hostLabel(endpoint)
	const short = cleanLabel(vendorSettings.short, 4) ?? firstGlyph(label)
	return {
		id,
		group: 'custom',
		label,
		short,
		aliases: [],
		routes: normalizeRoutes(vendorSettings.routes),
		custom: true,
		authMode,
		credential: credentialFor(id, authMode),
		display: displayFor(advanced.unit),
		adapter: 'custom',
		batch: 3,
		status: 'stable',
		note: '',
	}
}

/**
 * 设置里全部自定义厂商（按设置文件里的顺序）。
 * @param settings - 整份设置。
 * @returns 注册表条目数组。
 */
export function customVendorsFrom(settings) {
	const vendors = settings?.vendors
	if (vendors === null || typeof vendors !== 'object') return []
	return Object.keys(vendors).filter(isCustomVendorId).map((id) => customDescriptor(id, settings))
}

/**
 * 名称 → id 片段。
 * @param text - 用户输入的名字。
 * @returns 只含小写字母、数字与连字符的片段。
 */
export function slugify(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, '-')
		.replace(/^-+|-+$/gu, '')
		.slice(0, 40)
}

/**
 * 为一个新自定义厂商挑一个未被占用的 id。
 * @param settings - 整份设置。
 * @param label - 显示名。
 * @returns 形如 `custom-qiniu` 的 id。
 */
export function nextCustomId(settings, label) {
	const vendors = settings?.vendors ?? {}
	// 纯中文名字 slug 会为空，退到 api；id 只是内部标识，显示名可以随时改。
	const base = `custom-${slugify(label) || 'api'}`
	if (vendors[base] === undefined) return base
	let suffix = 2
	while (vendors[`${base}-${suffix}`] !== undefined) suffix += 1
	return `${base}-${suffix}`
}

/**
 * 读一条自定义设置里的路由列表。
 * @param vendorSettings - 该厂商的设置。
 * @returns route 数组。
 */
export function routesOf(vendorSettings) {
	return normalizeRoutes(vendorSettings?.routes)
}

/**
 * 清洗显示名。
 * @param value - 候选值。
 * @param max - 最大长度。
 * @returns 非空字符串或 undefined。
 */
function cleanLabel(value, max = 40) {
	if (typeof value !== 'string') return undefined
	const trimmed = value.trim()
	return trimmed === '' || trimmed.length > max ? undefined : trimmed
}

/**
 * 端点主机名兜底显示名。
 * @param endpoint - 接口地址。
 * @returns 主机名或默认名。
 */
function hostLabel(endpoint) {
	if (typeof endpoint !== 'string' || endpoint === '') return '自定义余额接口'
	try {
		const host = new URL(endpoint).hostname
		return host === '' ? '自定义余额接口' : host
	} catch {
		return '自定义余额接口'
	}
}

/**
 * 取第一个字形（徽标用，兼容中文与代理对）。
 * @param label - 显示名。
 * @returns 一个字符。
 */
function firstGlyph(label) {
	const text = typeof label === 'string' ? label.trim() : ''
	return text === '' ? '自' : [...text][0]
}
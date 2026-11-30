/**
 * dsh-balance-card 2.0 — 宿主半边。
 *
 * 一个自包含的余额/额度监控器：
 * - 只读 19 家厂商的官方账单/额度接口，凭据从 DSH `credentials` 按请求解析；
 * - 浏览器只拿到归一化读数、状态与错误码，永远拿不到 Key / Cookie / 原始响应；
 * - 设置写本插件自己的 `balance-settings-v2.json`（原子写、串行化），不写 loader；
 * - 多厂商 TPM / RPM 限流复用 `throttle*.js`，按规则隔离；旧千帆状态文件自动迁移。
 * - 控制台 Cookie 自动续期：保存响应轮换的新值，并由宿主定时保活。
 *
 * ## 路由
 *
 * 全部注册在 Connection 的鉴权 `/api` 通道上，只接受 loopback/owner：
 *
 * | 方法 | 路径 | 用途 |
 * |---|---|---|
 * | GET | `/api/dsh-balance-card/v2/snapshot` | 设置 + 厂商目录 + 全部读数 |
 * | GET | `/api/dsh-balance-card/v2/providers` | 厂商目录与凭据状态 |
 * | POST | `/api/dsh-balance-card/v2/settings` | 设置补丁 |
 * | POST | `/api/dsh-balance-card/v2/refresh` | 手动刷新（单家或全部） |
 * | POST | `/api/dsh-balance-card/v2/credentials` | 保存凭据 |
 * | POST | `/api/dsh-balance-card/v2/credentials/test` | 只测试，不保存 |
 * | POST | `/api/dsh-balance-card/v2/credentials/clear` | 清除凭据 |
 * | GET/POST | `/api/dsh-balance-card/v2/tools` | 工具状态与设置 |
 * | GET | `/api/dsh-balance-card/v2/throttle/status` | 多厂商限流状态 |
 * | POST | `/api/dsh-balance-card/v2/throttle/reset` | 重置学习值（可带 `{ ruleId }`） |
 * | GET | `/api/dsh-balance-card/v2/export` | 导出设置（不含密钥） |
 * | POST | `/api/dsh-balance-card/v2/import` | 导入设置 |
 * | GET | `/api/dsh-balance-card/v2/diagnostics` | 脱敏诊断 |
 *
 * ## 启动安全
 *
 * `inject` 为空：`credentials` / `connection` 通过 `ctx.inject` 的子 fiber 等待，
 * 任何一个服务缺席只会让本插件退化为「没有卡片」，不会让整页启动失败。
 * @module dsh-balance-card
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createCache } from './cache.js'
import { createCookieJar } from './cookies.js'
import { createCredentials } from './credentials.js'
import { ERROR_ADVICE, describeError } from './errors.js'
import { allVendors, allVendorsFor, monitorableVendorsFor, ROUTE_PREFIXES, routeMapFor, vendorByIdFor, vendorForRouteIn, vendorView } from './registry.js'
import { AUTH_FIELDS, AUTH_MODES, customDescriptor, isCustomVendorId, nextCustomId, normalizeRoutes } from './custom-config.js'
import { applySettingsPatch, defaultVendorSettings, migrateIfNeeded, readSettingsFile, settingsPaths, writeSettingsFile } from './settings.js'
import { createThrottleHost } from './throttle-host.js'
import { queryVendor, probeVendor } from './vendors/index.js'
import { maybeGenerateDigest, readDigest, readReport, recordSnapshot } from './report.js'

/** 本包版本（与 package.json 同步）。 */
export const PLUGIN_VERSION = '2.2.5'

/** 插件 id。 */
export const name = 'balance-monitor'

/** 没有任何硬依赖；全部能力在 `apply` 内通过 `ctx.inject` 获取。 */
export const inject = []

/** 路由前缀。 */
const API = '/api/dsh-balance-card/v2'

/** 默认超时与手动刷新节流。 */
const DEFAULT_TIMEOUT_MS = 15_000
const MANUAL_REFRESH_GAP_MS = 5_000
const SNAPSHOT_WAIT_MS = 2_500

/**
 * 读一份 JSON 文件；坏文件返回 undefined。
 * @param file - 绝对路径。
 * @returns 对象或 undefined。
 */
function readJson(file) {
	try {
		if (!existsSync(file)) return undefined
		const parsed = JSON.parse(readFileSync(file, 'utf8'))
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
	} catch {
		return undefined
	}
}

/** Cookie 续期状态文件名（只存元数据，不存 Cookie）。 */
const COOKIE_RENEWAL_FILE = 'cookie-renewal.json'
/** Cookie 续期状态文档版本。 */
const COOKIE_RENEWAL_VERSION = 1
/** 宿主保活检查间隔。 */
const RENEWAL_TICK_MS = 60_000

/**
 * 读回 Cookie 续期元数据。
 * @param file - 绝对路径。
 * @returns `{ version, vendors }`。
 */
function readRenewalState(file) {
	const parsed = readJson(file)
	const vendors =
		parsed?.vendors !== null && typeof parsed?.vendors === 'object' && !Array.isArray(parsed.vendors)
			? parsed.vendors
			: {}
	return { version: COOKIE_RENEWAL_VERSION, vendors }
}

/**
 * 原子写入 Cookie 续期元数据（临时文件 + rename）。
 * @param file - 绝对路径。
 * @param state - 状态文档。
 * @returns 是否写入成功。
 */
function writeRenewalState(file, state) {
	try {
		mkdirSync(dirname(file), { recursive: true })
		const temporary = `${file}.tmp`
		writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
		renameSync(temporary, file)
		return true
	} catch {
		return false
	}
}

/**
 * 统一失败响应。
 * @param code - 机器码。
 * @param message - 中文说明。
 * @param status - HTTP 状态。
 * @returns Response。
 */
function failure(code, message, status = 400) {
	return Response.json({ ok: false, error: { code, message } }, { status })
}

/**
 * 统一成功响应（禁止缓存）。
 * @param value - 响应体。
 * @returns Response。
 */
function success(value) {
	return Response.json({ ok: true, value }, { headers: { 'cache-control': 'no-store' } })
}

/**
 * 安全解析请求体。
 * @param request - Fetch Request。
 * @returns 对象或 undefined。
 */
async function bodyOf(request) {
	try {
		const parsed = await request.json()
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
	} catch {
		return undefined
	}
}

/**
 * 规范化用户粘贴的凭据：容忍 `Cookie:` 前缀与换行，不改变内容本身。
 * @param value - 原始输入。
 * @returns 规范化后的字符串。
 */
function normalizeSecret(value) {
	let text = typeof value === 'string' ? value.trim() : ''
	if (text === '') return ''
	text = text.replace(/^(?:cookie|authorization)\s*:\s*/iu, '').replace(/[\r\n]+/gu, ' ').trim()
	if (
		(text.startsWith('"') && text.endsWith('"')) ||
		(text.startsWith("'") && text.endsWith("'"))
	) {
		text = text.slice(1, -1).trim()
	}
	return text
}

/**
 * 一家厂商是否已经具备读取条件。
 *
 * 必填字段全部有值才算已配置；自定义接口与千问允许「只填端点」——它们的凭据
 * 是可选的，端点本身就是配置。
 * @param vendor - 注册表条目。
 * @param bundle - `{ field: value }`。
 * @param settings - 该厂商的设置。
 * @returns 是否可读。
 */
function isConfigured(vendor, fieldStates, settings) {
	// 自定义接口：端点本身就是配置；认证方式决定「有端点」够不够。
	if (vendor.custom === true) {
		const endpoint = settings?.advanced?.endpoint
		if (typeof endpoint !== 'string' || endpoint === '') return false
		if (vendor.authMode === 'none') return true
		const field = vendor.credential?.fields?.[0]?.field
		if (field === undefined) return true
		return (fieldStates ?? []).some((entry) => entry.field === field && entry.configured === true)
	}
	// 千问允许「只填端点覆盖」，凭据本身是可选的。
	if (vendor.id === 'qwen') {
		const endpoint = settings?.advanced?.endpoint
		return typeof endpoint === 'string' && endpoint !== ''
	}
	const fields = vendor.credential?.fields ?? []
	const states = new Map((fieldStates ?? []).map((entry) => [entry.field, entry.configured === true]))
	return fields.every((field) => states.get(field.field) === true)
}

/**
 * 生成本插件配置目录。
 * @param config - 行配置。
 * @returns 路径集合。
 */
function resolvePaths(config) {
	const paths = settingsPaths(config)
	const dir = paths.dir
	return {
		...paths,
		throttleStateFile:
			typeof config?.throttleStateFile === 'string' && config.throttleStateFile !== ''
				? config.throttleStateFile
				: join(dir, 'throttle-state.json'),
		reportFile: join(dir, 'daily-usage.json'),
	}
}

/**
 * 建一个可注入时钟的限流阀门（测试可替换 now/sleep）。
 * @param ctx - 插件上下文。
 * @param paths - 路径集合。
 * @returns 阀门。
 */
function createThrottle(ctx, paths) {
	return createThrottleHost({
		readSettings: () => readSettingsFile(paths.file),
		stateFile: paths.throttleStateFile,
		// 限流规则按厂商归并，因此这里必须和 UI 用同一张映射（含自定义接口关联的路由）。
		resolveVendor: (provider) => vendorForRouteIn(readSettingsFile(paths.file), provider),
		warn: (message) => ctx.logger?.warn?.(message),
	})
}

/**
 * 插件入口。
 * @param ctx - 插件上下文。
 * @param config - 行配置。
 */
export function apply(ctx, config) {
	const resolved = config !== null && typeof config === 'object' ? config : {}
	const paths = resolvePaths(resolved)
	const timeoutMs =
		typeof resolved.timeoutMs === 'number' && Number.isFinite(resolved.timeoutMs)
			? Math.min(60_000, Math.max(3_000, resolved.timeoutMs))
			: DEFAULT_TIMEOUT_MS

	/** 最近一次真实模型请求的 provider：会话事件拿不到时的兜底。 */
	let lastProvider = ''
	if (typeof ctx.on === 'function') {
		try {
			ctx.effect?.(
				() =>
					ctx.on('llm/stream', (request, next) => {
						if (typeof request?.provider === 'string' && request.provider !== '') lastProvider = request.provider
						return next(request)
					}),
				'balance-card: 记录当前 provider',
			)
		} catch (error) {
			ctx.logger?.warn?.(`balance-card: 无法记录 provider：${error instanceof Error ? error.message : String(error)}`)
		}
	}

	let throttle
	try {
		throttle = createThrottle(ctx, paths)
		// 把阀门挂到 llm/stream 的 waterfall 上：只治理命中的规则，其余直通。
		throttle.attach(ctx)
		ctx.effect?.(() => () => throttle.dispose(), 'balance-card: TPM / RPM 限流阀门')
	} catch (error) {
		ctx.logger?.warn?.(`balance-card: 限流阀门未启动：${error instanceof Error ? error.message : String(error)}`)
	}

	ctx.inject(['credentials', 'connection'], (scope) => {
		register(scope, {
			paths,
			timeoutMs,
			throttle,
			lastProvider: () => lastProvider,
		})
	})
}

/**
 * 注册全部路由。
 * @param ctx - 已注入服务的子上下文。
 * @param options - `{ paths, timeoutMs, throttle }`。
 */
function register(ctx, options) {
	const { paths, timeoutMs, throttle } = options
	const lastProvider = typeof options.lastProvider === 'function' ? options.lastProvider : () => ''
	const credentialsService = ctx.credentials
	const credentials = createCredentials(credentialsService)

	/** 首次迁移；失败只记录，不阻塞卡片。 */
	let migration = { migrated: false, notes: [] }
	let migrationError = ''
	try {
		migration = migrateIfNeeded(
			paths,
			allVendors().map((vendor) => vendor.id),
		)
	} catch (error) {
		migrationError = error instanceof Error ? error.message : String(error)
	}

	/** 设置写入串行化：读-改-写必须按顺序完成。 */
	let writeChain = Promise.resolve()
	/** 手动刷新节流。 */
	const lastManual = new Map()
	/** Cookie 续期元数据（不存 Cookie）。 */
	const renewalFile = join(paths.dir, COOKIE_RENEWAL_FILE)
	let renewalState = readRenewalState(renewalFile)
	/** 写回失败时暂存的新 Cookie：下一次请求优先使用它，避免「轮换后旧值立刻失效」。 */
	const pendingCookies = new Map()

	/**
	 * 记录一次续期结果。只写元数据文件，不碰 Cookie。
	 * @param vendorId - 厂商 id。
	 * @param patch - `{ lastAttemptAt?, lastSuccessAt?, updatedCount?, lastError? }`。
	 */
	const recordRenewal = (vendorId, patch) => {
		const prior =
			renewalState.vendors[vendorId] !== null && typeof renewalState.vendors[vendorId] === 'object'
				? renewalState.vendors[vendorId]
				: { lastAttemptAt: 0, lastSuccessAt: 0, updatedCount: 0, lastError: '' }
		renewalState.vendors[vendorId] = { ...prior, ...patch }
		writeRenewalState(renewalFile, renewalState)
	}

	/**
	 * 把响应里轮换出的 Cookie 写回 DSH 凭据库。
	 *
	 * 写回前先比对当前值：用户如果在请求期间手动换了 Cookie，就不覆盖新值。
	 * @param vendor - 注册表条目。
	 * @param field - Cookie 凭据字段。
	 * @param jar - 本次请求的 Cookie jar。
	 */
	const persistRenewedCookie = async (vendor, field, jar) => {
		const id = vendor.id
		const currentHit = await credentials.resolveFirst(field.refs)
		const current = currentHit?.value
		const pending = pendingCookies.get(id)
		const expected = pending?.basedOn ?? jar.original
		if (current !== undefined && current !== expected && current !== jar.original) {
			pendingCookies.delete(id)
			recordRenewal(id, { lastAttemptAt: Date.now(), lastError: '凭据已被手动更新，跳过本次写回。' })
			return
		}
		const saved = await credentials.saveVendor(vendor, 'cookie', jar.cookie)
		if (saved.ok === true) {
			pendingCookies.delete(id)
			const at = Date.now()
			const prior =
				renewalState.vendors[id] !== null && typeof renewalState.vendors[id] === 'object'
					? renewalState.vendors[id]
					: { lastAttemptAt: 0, lastSuccessAt: 0, updatedCount: 0, lastError: '' }
			recordRenewal(id, {
				lastAttemptAt: at,
				lastSuccessAt: at,
				updatedCount: (Number.isSafeInteger(prior.updatedCount) ? prior.updatedCount : 0) + 1,
				lastError: '',
			})
			return
		}
		// 写失败时把新值留在内存里：旧 bce-session 已经失效，不能再拿它去请求。
		pendingCookies.set(id, { basedOn: jar.original, value: jar.cookie })
		recordRenewal(id, { lastAttemptAt: Date.now(), lastError: saved.message ?? 'Cookie 写回失败。' })
	}

	/**
	 * 应用一份设置补丁并原子写入。
	 * @param patch - 浏览器补丁。
	 * @returns `{ ok: true, value }` 或 `{ ok: false, error }`。
	 */
	const patchSettings = (patch) => {
		const run = writeChain.then(() => {
			const outcome = applySettingsPatch(readSettingsFile(paths.file), patch)
			if (outcome.error !== undefined) return { ok: false, error: outcome.error }
			const written = writeSettingsFile(paths.file, outcome.next)
			// 开关/凭据/高级设置变化后，下一次读必须重新发请求。自定义厂商可能刚被
			// 新增或删除，所以按「内置 id + 设置里的 id」全量作废，而不是只看内置表。
			for (const id of new Set([...allVendors().map((vendor) => vendor.id), ...Object.keys(written.vendors)])) {
				cache.invalidate(id)
			}
			return { ok: true, value: written }
		})
		writeChain = run.catch(() => {})
		return run
	}

	/**
	 * 建缓存：真正发请求前才解析凭据。
	 * @param plan - `{ vendor, settings, configured }`。
	 * @returns 归一化读数。
	 */
	const fetchVendor = async (plan) => {
		const bundle = await credentials.bundleFor(plan.vendor, dshKeyRefs(plan.vendor))
		const vendorSettings = plan.settings ?? defaultVendorSettings()
		const field = (plan.vendor.credential?.fields ?? []).find((entry) => entry.field === 'cookie')
		const renewalCapable = plan.vendor.credential?.type === 'cookie' && plan.vendor.credential?.renewal?.available === true
		let cookie = bundle.cookie
		const pending = pendingCookies.get(plan.vendor.id)
		if (pending !== undefined && pending.basedOn === cookie) cookie = pending.value
		let jar
		if (
			renewalCapable &&
			vendorSettings.cookieRenew !== false &&
			field !== undefined &&
			typeof cookie === 'string' &&
			cookie !== ''
		) {
			const info = await credentials.describeRef(field.refs[0])
			// 环境变量提供的 Cookie 不可写；显示锁定态，也不做无意义的写回尝试。
			if (info === undefined || info.writable !== false) jar = createCookieJar(cookie)
		}
		try {
			const reading = await queryVendor(plan.vendor, {
				credentials: cookie === undefined ? bundle : { ...bundle, cookie },
				settings: vendorSettings,
				timeoutMs,
				cookieJar: jar,
			})
			if (jar !== undefined && jar.changed) await persistRenewedCookie(plan.vendor, field, jar)
			return reading
		} catch (error) {
			// 第一条请求已经轮换了 Cookie、第二条才失败时，仍要把新值保存下来；
			// 旧会话在厂商侧已经失效，不保存只会让下一次也失败。
			if (jar !== undefined && jar.changed) {
				try {
					await persistRenewedCookie(plan.vendor, field, jar)
				} catch {
					// 写回失败已由 persistRenewedCookie 记录；不要覆盖真正的读取错误。
				}
			}
			const described = describeError(error)
			if (renewalCapable && ['expired', 'unauthorized', 'forbidden'].includes(described.code)) {
				recordRenewal(plan.vendor.id, { lastAttemptAt: Date.now(), lastError: described.message })
			}
			const wrapped = new Error(described.message)
			wrapped.code = described.code
			wrapped.advice = described.advice
			if (described.status !== undefined) wrapped.status = described.status
			throw wrapped
		}
	}

	const cache = createCache({ fetchVendor, concurrency: 3 })

	/**
	 * 读取一家厂商的凭据状态（浏览器安全）。
	 * @param vendor - 注册表条目。
	 * @returns `{ bundle, configured, fields }`。
	 */
	const credentialStateOf = async (vendor) => {
		const state = await credentials.describeVendor(vendor, dshKeyRefs(vendor))
		return {
			...state,
			configured: isConfigured(vendor, state.fields, currentSettings().vendors[vendor.id] ?? defaultVendorSettings()),
		}
	}

	/**
	 * 当前设置（读文件 + 校验）。
	 * @returns 设置文档。
	 */
	const currentSettings = () => readSettingsFile(paths.file)

	/**
	 * 一家厂商的读取计划。
	 * @param vendor - 注册表条目。
	 * @param settings - 设置文档。
	 * @param configured - 凭据是否齐全。
	 * @returns plan。
	 */
	const planOf = (vendor, settings, configured) => ({
		vendor,
		settings: settings.vendors[vendor.id] ?? defaultVendorSettings(),
		enabled: (settings.vendors[vendor.id] ?? defaultVendorSettings()).enabled === true,
		configured,
		globalPollMs: settings.card.pollMs,
	})

	/**
	 * 把厂商能力与运行时续期状态合成浏览器可见的只读视图。
	 * @param vendor - 注册表条目。
	 * @param settings - 整份设置。
	 * @param state - `credentialStateOf()` 的结果（可选）。
	 * @returns `{ available, confirmed, enabled, writable, lastAttemptAt, ... }`。
	 */
	const cookieRenewalOf = (vendor, settings, state) => {
		const view = vendorView(vendor, settings.vendors[vendor.id] ?? defaultVendorSettings(), state)
		const runtime =
			renewalState.vendors[vendor.id] !== null && typeof renewalState.vendors[vendor.id] === 'object'
				? renewalState.vendors[vendor.id]
				: {}
		const field = (state?.fields ?? []).find((entry) => entry.field === 'cookie')
		return {
			...view.cookieRenewal,
			enabled: settings.vendors[vendor.id]?.cookieRenew !== false,
			writable: field?.writable !== false,
			lastAttemptAt: Number.isFinite(runtime.lastAttemptAt) ? runtime.lastAttemptAt : 0,
			lastSuccessAt: Number.isFinite(runtime.lastSuccessAt) ? runtime.lastSuccessAt : 0,
			updatedCount: Number.isSafeInteger(runtime.updatedCount) ? runtime.updatedCount : 0,
			lastError: typeof runtime.lastError === 'string' ? runtime.lastError : '',
		}
	}

	let renewalTimer = null
	let renewalBusy = false
	/**
	 * 后台保活：只对「已开启监控 + 已开启续期」的 Cookie 厂商按正常刷新间隔补一次读取。
	 *
	 * 这条路径与浏览器轮询共用 cache；cache 的 nextAt 会让它不会额外加速请求。
	 */
	const renewalTick = async () => {
		if (renewalBusy || credentials.available !== true) return
		renewalBusy = true
		try {
			const settings = currentSettings()
			for (const vendor of monitorableVendorsFor(settings)) {
				if (vendor.credential?.renewal?.available !== true) continue
				const vendorSettings = settings.vendors[vendor.id] ?? defaultVendorSettings()
				if (vendorSettings.enabled !== true || vendorSettings.cookieRenew === false) continue
				const state = await credentialStateOf(vendor)
				if (state.configured !== true) continue
				const record = cache.recordOf(vendor.id)
				if (record.fetchedAt !== 0 && Date.now() < record.nextAt) continue
				await cache.get(planOf(vendor, settings, true), { waitMs: 0 })
			}
		} catch (error) {
			ctx.logger?.warn?.(`balance-card: Cookie 保活失败：${error instanceof Error ? error.message : String(error)}`)
		} finally {
			renewalBusy = false
		}
	}
	renewalTimer = setInterval(() => {
		void renewalTick()
	}, RENEWAL_TICK_MS)
	if (typeof renewalTimer.unref === 'function') renewalTimer.unref()
	ctx.effect?.(() => () => {
		if (renewalTimer !== null) clearInterval(renewalTimer)
		renewalTimer = null
	}, 'balance-card: Cookie 自动续期保活')

	/**
	 * 组装快照：设置、厂商目录、读数、工具状态。
	 * @param options - `{ force?, waitMs?, vendorId? }`。
	 * @returns 快照。
	 */
	const snapshot = async ({ force = false, waitMs = 0, vendorId } = {}) => {
		const settings = currentSettings()
		const vendors = monitorableVendorsFor(settings)
		const states = new Map()
		await Promise.all(
			vendors.map(async (vendor) => {
				states.set(vendor.id, await credentialStateOf(vendor))
			}),
		)
		const targets = vendorId === undefined ? vendors : vendors.filter((vendor) => vendor.id === vendorId)
		const records = await Promise.all(
			targets.map(async (vendor) => {
				const state = states.get(vendor.id)
				const plan = planOf(vendor, settings, state?.configured === true)
				const record = await cache.get(plan, { force, waitMs })
				return [vendor.id, record]
			}),
		)
		const readings = {}
		for (const [id, record] of records) {
			readings[id] = {
				status: record.status,
				reading: record.reading,
				error: record.error,
				fetchedAt: record.fetchedAt,
				nextAt: record.nextAt,
			}
		}
		const roster = vendors.map((vendor) => {
			const state = states.get(vendor.id)
			const view = vendorView(vendor, settings.vendors[vendor.id] ?? defaultVendorSettings(), {
				configured: state?.configured === true,
			})
			return {
				...view,
				credentialFields: state?.fields ?? [],
				cookieRenewal: cookieRenewalOf(vendor, settings, state),
			}
		})
		const unsupported = allVendors()
			.filter((vendor) => vendor.status === 'unsupported')
			.map((vendor) => vendorView(vendor, defaultVendorSettings(), { configured: false }))

		// 日报只在这里顺手记一笔，不额外请求厂商。
		try {
			recordSnapshot(paths.reportFile, readings)
			maybeGenerateDigest(paths.reportFile, settings.tools.dailyReport)
		} catch {
			// 统计失败不影响读数。
		}

		return {
			version: PLUGIN_VERSION,
			settings,
			vendors: roster,
			unsupported,
			readings,
			tools: toolsView(settings),
			meta: {
				migrated: migration.migrated,
				migrationNotes: migration.notes,
				migrationError,
				credentialsAvailable: credentials.available,
				routeMap: routeMapFor(settings),
				// 自定义 provider 后缀（如 baiduqianfanlyq）由浏览器按同一张前缀表匹配。
				routePrefixes: ROUTE_PREFIXES,
				// 自定义接口的「关联厂商」下拉数据：DSH 里已配置的 provider route。
				providers: providerRoutes(settings),
				// 最近一次真实模型请求的 provider；浏览器优先用会话事件，拿不到时用这个。
				currentProvider: lastProvider(),
				// 新会话尚未选模型时，用 DSH 的全局默认选择兜底。
				defaultProvider: defaultProvider(),
				generatedAt: Date.now(),
			},
		}
	}

	/**
	 * DSH 里已配置的 provider route 列表（给自定义接口的关联下拉用）。
	 *
	 * 取 `llm-pi-ai.providers` 的键，再补上设置里已经被关联、但当前还没配置的路由，
	 * 这样改过名或暂时没启用的关联不会在编辑面板里消失。
	 * @param settings - 整份设置。
	 * @returns route 字符串数组。
	 */
	const providerRoutes = (settings) => {
		const out = []
		const seen = new Set()
		const add = (route) => {
			if (typeof route !== 'string' || route === '') return
			const key = route.toLowerCase()
			if (seen.has(key)) return
			seen.add(key)
			out.push(route)
		}
		const providers = sectionOf('llm-pi-ai')?.providers
		if (providers !== null && typeof providers === 'object') {
			for (const route of Object.keys(providers)) add(route)
		}
		for (const vendor of allVendorsFor(settings)) {
			if (vendor.custom !== true) continue
			for (const route of vendor.routes) add(route)
		}
		return out
	}

	/**
	 * DSH 的全局默认模型选择（新会话尚未选择时使用）。
	 * @returns provider route 或空串。
	 */
	const defaultProvider = () => {
		try {
			const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
			const provider = selection?.provider
			return typeof provider === 'string' ? provider : ''
		} catch {
			return ''
		}
	}

	/**
	 * 工具状态投影。
	 * @param settings - 设置文档。
	 * @returns 工具与限流状态。
	 */
	const toolsView = (settings) => {
		let throttleStatus = null
		const routesByRule = routesByRuleFor(false)
		const governedRoutes = [...new Set(Object.values(routesByRuleFor(true)).flat())]
		if (throttle !== undefined) {
			try {
				throttleStatus = throttle.status({
					retryHint: retryHintFor(governedRoutes),
					governedRoutes,
					routesByRule,
				})
			} catch {
				throttleStatus = null
			}
		}
		return {
			rateLimit: {
				settings: settings.tools.rateLimit,
				status: throttleStatus,
			},
			lowBalanceAlert: settings.tools.lowBalanceAlert,
			dailyReport: {
				settings: settings.tools.dailyReport,
				days: readReport(paths.reportFile),
				digest: readDigest(paths.reportFile),
			},
			slots: [],
			notifySupported: false,
		}
	}

	/**
	 * 当前 DSH 配置里的 provider route → 它命中的规则。
	 * @param enabledOnly - 只统计当前会真正生效的规则；状态页需要看到全部规则时传 false。
	 * @returns `{ [ruleId]: string[] }`。
	 */
	const routesByRuleFor = (enabledOnly = true) => {
		const map = {}
		if (throttle === undefined) return map
		const providers = sectionOf('llm-pi-ai')?.providers
		if (providers === null || typeof providers !== 'object') return map
		for (const provider of Object.keys(providers)) {
			const rule = throttle.ruleFor(provider, { enabledOnly })
			if (rule === null) continue
			if (!Array.isArray(map[rule.id])) map[rule.id] = []
			map[rule.id].push(provider)
		}
		return map
	}

	/**
	 * 读取一次设置服务快照，短 TTL 缓存。
	 * 一次 snapshot 会为每家 API 厂商查同一个 `llm-pi-ai` section；不缓存会把
	 * `settings.describe()` 调几十次。500ms 足够覆盖一次请求，也不会让刚改的
	 * apiKeyEnv 长时间不生效。
	 * @returns describe() 行数组，服务缺席时为空数组。
	 */
	let describedRows = null
	let describedRowsAt = 0
	const describeRows = () => {
		const now = Date.now()
		if (describedRows !== null && now - describedRowsAt < 500) return describedRows
		try {
			const settings = ctx.get('settings')
			if (settings === undefined || typeof settings.describe !== 'function') return []
			describedRows = settings.describe()
			describedRowsAt = now
			return describedRows
		} catch {
			return []
		}
	}

	/**
	 * 读一个设置 section（限流提示/官方 Key 复用用）。
	 * @param namespace - 设置命名空间。
	 * @returns section 对象或 undefined。
	 */
	const sectionOf = (namespace) => {
		const row = describeRows().find((entry) => entry !== null && entry.ns === namespace)
		const value = row?.value
		return value !== null && typeof value === 'object' ? value : undefined
	}

	/**
	 * DSH 官方提供商已经配置好的 API Key 引用。
	 *
	 * 只对 `api-key` 类型生效：这些厂商的账单接口通常接受与推理相同的 Key。
	 * 控制台 Cookie / OAuth / AK-SK / 本机登录态不属于这里——能调用模型不代表
	 * 能用同一份凭据读余额。
	 * @param vendor - 注册表条目。
	 * @returns `{ key: string[] }`，没有可复用引用时为空对象。
	 */
	const dshKeyRefs = (vendor) => {
		if (vendor?.credential?.type !== 'api-key') return {}
		const refs = new Set()
		const providers = sectionOf('llm-pi-ai')?.providers
		if (providers !== null && typeof providers === 'object') {
			for (const [route, profile] of Object.entries(providers)) {
				// 含自定义接口关联的路由：Bearer 模式下可直接复用那家的 Key。
				if (vendorForRouteIn(currentSettings(), route) !== vendor.id) continue
				const ref = profile?.apiKeyEnv
				if (typeof ref === 'string' && ref !== '') refs.add(ref)
			}
		}
		if (vendor.id === 'deepseek') {
			const ref = sectionOf('llm-deepseek-api-key')?.apiKeyEnv
			if (typeof ref === 'string' && ref !== '') refs.add(ref)
		}
		return refs.size === 0 ? {} : { key: [...refs] }
	}

	/** @returns 被阀门治理的 provider id。 */
	const governedRoutesFor = () => [...new Set(Object.values(routesByRuleFor()).flat())]

	/**
	 * 被治理路由的重试策略提示（取第一条被治理路由，与旧行为一致）。
	 * @param governed - 被治理的 provider 列表；省略时现算。
	 * @returns `{ provider, maxRetries, configured }` 或 null。
	 */
	const retryHintFor = (governed = governedRoutesFor()) => {
		const providers = sectionOf('llm-pi-ai')?.providers
		if (providers === null || typeof providers !== 'object') return null
		for (const provider of governed) {
			const profile = providers[provider]
			if (profile === undefined) continue
			const configured = profile.retryPolicy
			const maxRetries =
				configured !== null && typeof configured === 'object' && Number.isInteger(configured.maxRetries)
					? Math.max(0, configured.maxRetries)
					: 5
			return { provider, maxRetries, configured: configured !== undefined }
		}
		return null
	}

	/**
	 * 注册一个鉴权路由。
	 * @param path - 精确路径。
	 * @param methods - HTTP 方法。
	 * @param handler - 处理函数。
	 */
	const route = (path, methods, handler) => {
		ctx.connection.fetch.register({
			path,
			methods,
			requestBody: 'buffered',
			fetch: async (request) => {
				try {
					return await handler(request)
				} catch (error) {
					const described = describeError(error)
					return Response.json(
						{ ok: false, error: { ...described, advice: ERROR_ADVICE[described.code] ?? described.advice } },
						{ status: 500 },
					)
				}
			},
		})
	}

	route(`${API}/snapshot`, ['GET'], async () => success(await snapshot({ waitMs: SNAPSHOT_WAIT_MS })))

	route(`${API}/providers`, ['GET'], async () => {
		const settings = currentSettings()
		const vendors = monitorableVendorsFor(settings)
		const states = new Map()
		await Promise.all(vendors.map(async (vendor) => states.set(vendor.id, await credentialStateOf(vendor))))
		return success({
			vendors: vendors.map((vendor) => {
				const state = states.get(vendor.id)
				return {
					...vendorView(vendor, settings.vendors[vendor.id] ?? defaultVendorSettings(), {
						configured: state?.configured === true,
					}),
					credentialFields: state?.fields ?? [],
					cookieRenewal: cookieRenewalOf(vendor, settings, state),
				}
			}),
			unsupported: allVendors()
				.filter((vendor) => vendor.status === 'unsupported')
				.map((vendor) => vendorView(vendor, defaultVendorSettings(), { configured: false })),
			routeMap: routeMapFor(settings),
		})
	})

	route(`${API}/settings`, ['GET', 'POST'], async (request) => {
		if (request.method === 'GET') {
			return success({ settings: currentSettings(), migration: { ...migration, error: migrationError } })
		}
		const patch = await bodyOf(request)
		if (patch === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const outcome = await patchSettings(patch)
		if (outcome.ok !== true) return failure('invalid-patch', outcome.error)
		return success({ settings: outcome.value })
	})

	route(`${API}/refresh`, ['POST'], async (request) => {
		const body = (await bodyOf(request)) ?? {}
		const vendorId = typeof body.vendorId === 'string' ? body.vendorId : ''
		const settings = currentSettings()
		const now = Date.now()
		if (vendorId !== '') {
			const vendor = vendorByIdFor(settings, vendorId)
			if (vendor === undefined || vendor.status === 'unsupported') {
				return failure('unknown-vendor', `未知厂商：${vendorId}`, 404)
			}
			const state = await credentialStateOf(vendor)
			const last = lastManual.get(vendorId) ?? 0
			if (now - last < MANUAL_REFRESH_GAP_MS) {
				return success({ throttled: true, retryAfterMs: MANUAL_REFRESH_GAP_MS - (now - last) })
			}
			lastManual.set(vendorId, now)
			const plan = planOf(vendor, settings, state.configured)
			cache.invalidate(vendorId)
			const record = await cache.get(plan, { force: true, waitMs: timeoutMs + 1_000 })
			return success({
				throttled: false,
				readings: {
					[vendorId]: {
						status: record.status,
						reading: record.reading,
						error: record.error,
						fetchedAt: record.fetchedAt,
					},
				},
			})
		}

		// 全部刷新：每家独立 5 秒节流，并发由缓存闸门限制。
		const vendors = monitorableVendorsFor(settings)
		const states = new Map()
		await Promise.all(vendors.map(async (vendor) => states.set(vendor.id, await credentialStateOf(vendor))))
		const readings = {}
		await Promise.all(
			vendors.map(async (vendor) => {
				const last = lastManual.get(vendor.id) ?? 0
				if (now - last < MANUAL_REFRESH_GAP_MS) {
					const record = cache.recordOf(vendor.id)
					readings[vendor.id] = { status: record.status, reading: record.reading, error: record.error, fetchedAt: record.fetchedAt, throttled: true }
					return
				}
				lastManual.set(vendor.id, now)
				const plan = planOf(vendor, settings, states.get(vendor.id)?.configured === true)
				cache.invalidate(vendor.id)
				const record = await cache.get(plan, { force: true, waitMs: timeoutMs + 1_000 })
				readings[vendor.id] = { status: record.status, reading: record.reading, error: record.error, fetchedAt: record.fetchedAt }
			}),
		)
		return success({ throttled: false, readings })
	})

	route(`${API}/credentials`, ['POST'], async (request) => {
		const body = await bodyOf(request)
		if (body === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const vendorId = typeof body.vendorId === 'string' ? body.vendorId : ''
		const field = typeof body.field === 'string' ? body.field : ''
		const vendor = vendorByIdFor(currentSettings(), vendorId)
		if (vendor === undefined || vendor.status === 'unsupported') return failure('unknown-vendor', `未知厂商：${vendorId}`, 404)
		const value = normalizeSecret(body.value)
		if (value === '') return failure('invalid-credential', '凭据不能为空。')
		const saved = await credentials.saveVendor(vendor, field, value)
		if (saved.ok !== true) return failure('save-failed', saved.message, 500)
		if (field === 'cookie') {
			pendingCookies.delete(vendor.id)
			recordRenewal(vendor.id, { lastError: '' })
		}
		cache.invalidate(vendor.id)
		const state = await credentialStateOf(vendor)
		// 只回公开字段：bundle 里的明文永远不出 host。
		return success({
			saved: true,
			credential: { configured: state.configured, fields: state.fields, type: state.type, consoleUrl: state.consoleUrl },
		})
	})

	route(`${API}/credentials/test`, ['POST'], async (request) => {
		const body = await bodyOf(request)
		if (body === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const vendorId = typeof body.vendorId === 'string' ? body.vendorId : ''
		const vendor = vendorByIdFor(currentSettings(), vendorId)
		if (vendor === undefined || vendor.status === 'unsupported') return failure('unknown-vendor', `未知厂商：${vendorId}`, 404)
		const settings = currentSettings()
		const vendorSettings = settings.vendors[vendor.id] ?? defaultVendorSettings()
		const saved = await credentials.bundleFor(vendor, dshKeyRefs(vendor))
		const overrides = {}
		if (typeof body.field === 'string' && typeof body.value === 'string' && body.value !== '') {
			overrides[body.field] = normalizeSecret(body.value)
		}
		const result = await probeVendor(vendor, {
			credentials: { ...saved, ...overrides },
			settings: vendorSettings,
			timeoutMs,
		})
		return success(result)
	})

	route(`${API}/credentials/clear`, ['POST'], async (request) => {
		const body = await bodyOf(request)
		if (body === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const vendorId = typeof body.vendorId === 'string' ? body.vendorId : ''
		const field = typeof body.field === 'string' ? body.field : ''
		const vendor = vendorByIdFor(currentSettings(), vendorId)
		if (vendor === undefined || vendor.status === 'unsupported') return failure('unknown-vendor', `未知厂商：${vendorId}`, 404)
		const cleared = await credentials.clearVendor(vendor, field)
		if (cleared.ok !== true) return failure('clear-failed', cleared.message, 500)
		if (field === 'cookie') pendingCookies.delete(vendor.id)
		cache.invalidate(vendor.id)
		const state = await credentialStateOf(vendor)
		return success({
			cleared: true,
			credential: { configured: state.configured, fields: state.fields, type: state.type, consoleUrl: state.consoleUrl },
		})
	})

	/**
	 * 校验一条自定义接口草稿（面板提交的原始对象）。
	 *
	 * 只做「能落到设置文件里」的最低校验；数值范围的最终归一化交给
	 * `normalizeVendorSettings`，避免这里和设置 schema 各写一套规则。
	 * @param body - 请求体。
	 * @returns `{ value }` 或 `{ error }`。
	 */
	const customDraftOf = (body) => {
		const label = typeof body.label === 'string' ? body.label.trim() : ''
		if (label === '' || label.length > 40) return { error: '名称需要一个 1–40 字的显示名。' }
		const short = typeof body.short === 'string' ? body.short.trim() : ''
		if (short.length > 4) return { error: '短名最多 4 个字。' }
		const advanced =
			body.advanced !== null && typeof body.advanced === 'object' && !Array.isArray(body.advanced) ? body.advanced : {}
		const endpoint = typeof advanced.endpoint === 'string' ? advanced.endpoint.trim() : ''
		if (endpoint === '') return { error: '请填写余额接口地址。' }
		if (!/^https:\/\//iu.test(endpoint)) return { error: '余额接口只支持 HTTPS 地址。' }
		const authMode = AUTH_MODES.includes(body.authMode) ? body.authMode : 'none'
		const routes = normalizeRoutes(body.routes)
		return {
			value: {
				enabled: body.enabled !== false,
				label,
				short,
				routes,
				authMode,
				cookieRenew: body.cookieRenew !== false,
				pollMs: body.pollMs,
				warnPercent: body.warnPercent,
				advanced: { ...advanced, endpoint },
			},
		}
	}

	/**
	 * 一个 route 是否已经被别的厂商占用。
	 * @param settings - 整份设置。
	 * @param routes - 本条想关联的路由。
	 * @param selfId - 正在编辑的厂商 id（允许保留自己的路由）。
	 * @returns 占用者 id 或 undefined。
	 */
	const routeOwnerOf = (settings, routes, selfId) => {
		const map = routeMapFor(settings)
		for (const route of routes) {
			const owner = map[String(route).toLowerCase()]
			if (owner !== undefined && owner !== selfId) return owner
		}
		return undefined
	}

	/**
	 * 新增或更新一个自定义接口。
	 *
	 * 名称 → id 只在新加时生成一次；id 生成后不再变化，凭据引用因此保持稳定。
	 */
	route(`${API}/custom`, ['POST'], async (request) => {
		const body = await bodyOf(request)
		if (body === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const settings = currentSettings()
		const draft = customDraftOf(body)
		if (draft.error !== undefined) return failure('invalid-custom', draft.error)
		const requested = typeof body.id === 'string' ? body.id : ''
		if (requested !== '' && !isCustomVendorId(requested)) {
			return failure('invalid-custom', `不能把内置厂商改成自定义接口：${requested}`)
		}
		const id = requested === '' ? nextCustomId(settings, draft.value.label) : requested
		const owner = routeOwnerOf(settings, draft.value.routes, id)
		if (owner !== undefined) {
			const label = vendorByIdFor(settings, owner)?.label ?? owner
			return failure('route-taken', `路由已被「${label}」占用，换一个或先解除那边的关联。`)
		}
		const outcome = await patchSettings({ vendors: { [id]: draft.value } })
		if (outcome.ok !== true) return failure('invalid-custom', outcome.error)
		cache.invalidate(id)
		return success({ id, settings: outcome.value })
	})

	/**
	 * 用面板里还没保存的草稿测一次连接。
	 *
	 * 与「保存并测试」分开是为了：地址写错、认证方式还没选好时，用户也能先验证再落盘。
	 */
	route(`${API}/custom/test`, ['POST'], async (request) => {
		const body = await bodyOf(request)
		if (body === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const settings = currentSettings()
		const draft = customDraftOf(body)
		if (draft.error !== undefined) return failure('invalid-custom', draft.error)
		const id = isCustomVendorId(body.id) ? body.id : 'custom-preview'
		const vendorSettings = { ...(settings.vendors[id] ?? {}), ...draft.value }
		const vendor = customDescriptor(id, { ...settings, vendors: { ...settings.vendors, [id]: vendorSettings } })
		const saved = await credentials.bundleFor(vendor, {})
		const field = AUTH_FIELDS[draft.value.authMode]
		const typed = typeof body.value === 'string' ? normalizeSecret(body.value) : ''
		const overrides = typed !== '' && field !== undefined ? { [field]: typed } : {}
		const result = await probeVendor(vendor, {
			credentials: { ...saved, ...overrides },
			settings: vendorSettings,
			timeoutMs,
		})
		return success(result)
	})

	/** 删除一个自定义接口：设置、凭据引用与缓存一起清掉，限流规则保留。 */
	route(`${API}/custom/delete`, ['POST'], async (request) => {
		const body = await bodyOf(request)
		if (body === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const id = typeof body.id === 'string' ? body.id : ''
		if (!isCustomVendorId(id)) return failure('unknown-vendor', `不是自定义接口：${id || '(空)'}`, 404)
		const settings = currentSettings()
		if (settings.vendors[id] === undefined) return failure('unknown-vendor', `未知厂商：${id}`, 404)
		const vendor = customDescriptor(id, settings)
		for (const field of vendor.credential?.fields ?? []) {
			await credentials.clearVendor(vendor, field.field)
		}
		pendingCookies.delete(id)
		const outcome = await patchSettings({ vendors: { [id]: null } })
		if (outcome.ok !== true) return failure('invalid-custom', outcome.error)
		cache.invalidate(id)
		return success({ deleted: id, settings: outcome.value })
	})

	route(`${API}/tools`, ['GET', 'POST'], async (request) => {
		if (request.method === 'GET') return success(toolsView(currentSettings()))
		const body = await bodyOf(request)
		if (body === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const patch = body.tools !== null && typeof body.tools === 'object' ? { tools: body.tools } : { tools: body }
		const outcome = await patchSettings(patch)
		if (outcome.ok !== true) return failure('invalid-patch', outcome.error)
		return success(toolsView(outcome.value))
	})

	route(`${API}/throttle/status`, ['GET'], async () => {
		if (throttle === undefined) return failure('throttle-unavailable', '限流阀门未启动。', 503)
		const routesByRule = routesByRuleFor(false)
		const governedRoutes = [...new Set(Object.values(routesByRuleFor(true)).flat())]
		return success(
			throttle.status({
				retryHint: retryHintFor(governedRoutes),
				governedRoutes,
				routesByRule,
			}),
		)
	})

	route(`${API}/throttle/reset`, ['POST'], async (request) => {
		if (throttle === undefined) return failure('throttle-unavailable', '限流阀门未启动。', 503)
		const body = (await bodyOf(request)) ?? {}
		const ruleId = typeof body.ruleId === 'string' ? body.ruleId : ''
		const routesByRule = routesByRuleFor(false)
		const governedRoutes = [...new Set(Object.values(routesByRuleFor(true)).flat())]
		return success(
			throttle.reset(ruleId, {
				retryHint: retryHintFor(governedRoutes),
				governedRoutes,
				routesByRule,
			}),
		)
	})

	route(`${API}/export`, ['GET'], async () => {
		const settings = currentSettings()
		const credentialsState = {}
		for (const vendor of monitorableVendorsFor(settings)) {
			const state = await credentialStateOf(vendor)
			const fields = {}
			for (const field of state.fields) fields[field.field] = field.configured
			credentialsState[vendor.id] = fields
		}
		return success({
			version: PLUGIN_VERSION,
			exportedAt: new Date().toISOString(),
			settings,
			credentials: credentialsState,
		})
	})

	route(`${API}/import`, ['POST'], async (request) => {
		const body = await bodyOf(request)
		if (body === undefined) return failure('invalid-json', '请求体不是 JSON 对象。')
		const imported = body.settings !== null && typeof body.settings === 'object' ? body.settings : body
		const outcome = await patchSettings({ ...imported, version: 2 })
		if (outcome.ok !== true) return failure('invalid-import', outcome.error)
		return success({ imported: true, settings: outcome.value })
	})

	route(`${API}/diagnostics`, ['GET'], async () => {
		const settings = currentSettings()
		const vendors = []
		for (const vendor of monitorableVendorsFor(settings)) {
			const state = await credentialStateOf(vendor)
			const record = cache.recordOf(vendor.id)
			vendors.push({
				id: vendor.id,
				label: vendor.label,
				status: vendor.status,
				enabled: settings.vendors[vendor.id]?.enabled === true,
				configured: state.configured,
				readingStatus: record.status,
				fetchedAt: record.fetchedAt,
				errorCode: record.error?.code ?? '',
				errorMessage: typeof record.error?.message === 'string' ? record.error.message.slice(0, 200) : '',
			})
		}
		return success({
			version: PLUGIN_VERSION,
			settingsPath: paths.file,
			settingsExists: existsSync(paths.file),
			migration,
			migrationError,
			credentialsAvailable: credentials.available,
			vendors,
			generatedAt: new Date().toISOString(),
		})
	})
}

/** 供测试直接使用的工具函数。 */
export { isConfigured, normalizeSecret, resolvePaths }
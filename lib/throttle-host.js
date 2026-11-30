/**
 * TPM / RPM 限流阀门 — 宿主接线。
 *
 * 这里把 `lib/throttle.js` 的纯算法接到真实运行时上：一个 `llm/stream`
 * 中间件做闸门与观测、每规则一个先进先出排队器、一个定时 tick（恢复增长 /
 * 每日衰减 / 状态落盘），以及状态面板与重置入口。
 *
 * ## 为什么闸门挂在 `llm/stream` 而不是 `agent/request`
 *
 * 三个候选接线点，探针结论如下（dsh 0.2.2-rc.5 源码核对 + 实际行为验证）：
 *
 * | 接线点 | 参数 | 能否 await 延迟 | 能否看到 messages/tools | 能否看到用量/失败码 |
 * | --- | --- | --- | --- | --- |
 * | `agent/request` | `{turn, step, signal}` → 返回 call config | 能（外层 await） | **不能**（只有 provider/model/采样参数，消息在此之后才由会话拼出） | 不能 |
 * | `llm-pi-ai/request-headers` | `(request, headers)`，同步 | **不能**（同步 waterfall，await 会被忽略） | 能（request 里就有） | 否 |
 * | `llm/stream` | `GenerateOptions`（provider/model/messages/tools/maxTokens/signal…） | 能（返回 asyncIterable，可在首次 next 前 await） | 能 | 能（`usage` / `finish.failure`） |
 *
 * `agent/request` 缺的恰好是限流最需要的两样东西：一次请求有多大（messages/tools）
 * 和这次的结果（429 还是成功）。而 `llm/stream` 是唯一同时给出「完整请求」与
 * 「完整流事件」的位置，且它的返回值是 async iterable —— 只要在第一次 `next()`
 * 之前等待，HTTP 请求就真的还没发出去。因此这里的选择不是偏好，而是能力决定的。
 *
 * 代价是闸门运行时 `AssistantStreamAttempt` 已经 `start()`（界面上会先显示
 * 「正在生成」再开始等），这是排队语义本身，不是错误。
 *
 * @module dsh-balance-card/throttle-host
 */
import {
	MAX_QUEUE_DEPTH,
	MAX_QUEUE_WAIT_MS,
	PRIOR_UNKNOWN,
	PROBE_PACE_DEFAULT,
	PROBE_PACE_IDS,
	RPM_FLOOR,
	TPM_FLOOR,
	WINDOW_MS,
	applyAdmission,
	applyCompletion,
	applyDailyUpkeep,
	applyGrowth,
	applyLimitSignal,
	applyRateLimit,
	classifyFailure,
	createRouteState,
	failureGuidance,
	needTokens,
	planAdmission,
	pruneWindow,
	resetLearning,
	resolveTargets,
	statusOf,
} from './throttle.js'
import { legacyQianfanRule, normalizeRateLimitRule } from './settings.js'
import { loadThrottleState, writeThrottleState } from './throttle-state.js'

/** 设置快照的最长新鲜期：文件很小，但没必要为每个 chunk 读一次磁盘。 */
const SETTINGS_TTL_MS = 2_000
/** 排队器重新评估的最大间隔：并发名额靠释放唤醒，这里只是兜底与冷却计时。 */
const POLL_MS = 400
/** 状态 tick 间隔：恢复增长 / 每日衰减 / 落盘都在这里做。 */
const TICK_MS = 5_000

/** 这个阀门治理的旧千帆路由：provider 名里出现 qianfan / baidu 即可（大小写无关）。 */
const QIANFAN_PROVIDER = /(?:qianfan|baidu)/iu

/**
 * 旧千帆路由识别；保留给旧测试与旧状态迁移。
 * @param provider - 路由 id。
 * @returns 是否治理。
 */
export function isQianfanProvider(provider) {
	return typeof provider === 'string' && QIANFAN_PROVIDER.test(provider)
}

/**
 * 把一份**旧版**设置文档收敛成阀门要用的字段。
 *
 * 2.1 起宿主使用 `rateLimitSettings()`；这个函数保留给旧文档、旧测试与迁移路径。
 * @param document - 合并后的设置文档。
 * @returns 旧阀门设置。
 */
export function throttleSettings(document) {
	const source = document !== null && typeof document === 'object' ? document : {}
	const tool =
		source.tools !== null && typeof source.tools === 'object' &&
		source.tools.qianfanThrottle !== null && typeof source.tools.qianfanThrottle === 'object'
			? source.tools.qianfanThrottle
			: undefined
	const pick = (key, legacy) => (tool !== undefined && tool[key] !== undefined ? tool[key] : source[legacy])
	const number = (value, fallback, low, high) =>
		typeof value === 'number' && Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback
	const presetValue = pick('preset', 'throttlePreset')
	const preset =
		presetValue === 'low' || presetValue === 'mid' || presetValue === 'high' || presetValue === 'unlimited'
			? presetValue
			: 'mid'
	const manualValue = pick('manual', 'throttleManual')
	const manual = manualValue !== null && typeof manualValue === 'object' ? manualValue : undefined
	const probePaceValue = pick('probePace', 'throttleProbePace')
	return {
		enabled: pick('enabled', 'throttleEnabled') === true,
		mode: pick('mode', 'throttleMode') === 'manual' ? 'manual' : 'dynamic',
		probe: pick('probe', 'throttleProbe') !== false,
		probePace: PROBE_PACE_IDS.includes(probePaceValue) ? probePaceValue : PROBE_PACE_DEFAULT,
		preset,
		manual,
		safety: number(pick('safety', 'throttleSafety'), 0.7, 0.5, 0.95),
		maxConcurrent: Math.round(number(pick('maxConcurrent', 'throttleMaxConcurrent'), 2, 1, 5)),
		cooldownCapMs: number(pick('cooldownCapMs', 'throttleCooldownCapMs'), 600_000, 60_000, 3_600_000),
		queueTimeoutMs: number(pick('queueTimeoutMs', 'throttleQueueTimeoutMs'), MAX_QUEUE_WAIT_MS, 10_000, MAX_QUEUE_WAIT_MS),
	}
}

/**
 * 把一份设置文档收敛成「多规则」快照。
 *
 * 新文档读 `tools.rateLimit`；没有时把旧 `qianfanThrottle` / 顶层 throttle* 字段
 * 转成一条百度千帆规则，保证升级后的旧状态与旧测试仍有确定语义。
 * @param document - 设置文档。
 * @returns `{ enabled, rules }`。
 */
export function rateLimitSettings(document) {
	const source = document !== null && typeof document === 'object' ? document : {}
	const tool = source.tools !== null && typeof source.tools === 'object' ? source.tools.rateLimit : undefined
	if (tool !== null && typeof tool === 'object' && !Array.isArray(tool)) {
		const rules = []
		const rawRules = tool.rules !== null && typeof tool.rules === 'object' && !Array.isArray(tool.rules) ? tool.rules : {}
		for (const [id, raw] of Object.entries(rawRules)) {
			const rule = normalizeRateLimitRule(raw, id)
			if (rule !== undefined) rules.push(rule)
		}
		return { enabled: tool.enabled === true, rules }
	}
	// 旧文档：一个阀门 = 一条百度千帆规则。
	const legacy = throttleSettings(source)
	const rule = normalizeRateLimitRule(legacyQianfanRule(legacy), 'baidu-qianfan')
	return { enabled: legacy.enabled, rules: rule === undefined ? [] : [rule] }
}

/**
 * 排队被拒绝的原因，附中文说明，供上层 agent 与用户直接读懂。
 */
export class ThrottleError extends Error {
	/**
	 * @param code - `THROTTLE_QUEUE_FULL` / `THROTTLE_QUEUE_TIMEOUT` / `ABORTED`。
	 * @param message - 中文说明。
	 */
	constructor(code, message) {
		super(message)
		this.name = 'ThrottleError'
		this.code = code
	}
}

/** @param rule - 规则。 @returns 用于比较配置变化的签名。 */
function signatureOf(rule) {
	return JSON.stringify([
		rule.mode,
		rule.gates,
		rule.limits,
		rule.start,
		rule.safety,
		rule.probe,
		rule.probePace,
		rule.concurrency,
		rule.cooldownCapMs,
		rule.queueTimeoutMs,
		rule.unlimited,
		rule.match,
	])
}

/**
 * 规则的起始先验：动态模式用 start，固定模式用 limits；未启用的闸门退回未知先验。
 * @param rule - 规则。
 * @returns `{ rpm, tpm }`。
 */
function priorOf(rule) {
	const gates = rule.gates ?? { rpm: true, tpm: true }
	const rpm = rule.mode === 'fixed' ? rule.limits?.rpm : rule.start?.rpm
	const tpm = rule.mode === 'fixed' ? rule.limits?.tpm : rule.start?.tpm
	return {
		rpm: gates.rpm === false ? PRIOR_UNKNOWN.rpm : Math.max(RPM_FLOOR, Number.isFinite(rpm) ? rpm : PRIOR_UNKNOWN.rpm),
		tpm: gates.tpm === false ? PRIOR_UNKNOWN.tpm : Math.max(TPM_FLOOR, Number.isFinite(tpm) ? tpm : PRIOR_UNKNOWN.tpm),
	}
}

/**
 * 建一个限流控制器。
 *
 * @param options - `{ readSettings, stateFile, resolveVendor?, now?, sleep?, warn? }`：
 *   `readSettings` 返回合并后的设置文档；`resolveVendor(provider)` 把路由映射到厂商 id；
 *   `stateFile` 是 `throttle-state.json` 的绝对路径；其余为测试注入。
 * @returns 控制器。
 */
export function createThrottleHost(options) {
	const readSettings = options.readSettings
	const stateFile = options.stateFile
	const now = options.now ?? (() => Date.now())
	const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
	const warn = options.warn ?? (() => {})
	const resolveVendor =
		typeof options.resolveVendor === 'function'
			? options.resolveVendor
			: (provider) => (isQianfanProvider(provider) ? 'baidu-qianfan' : '')

	/** ruleId → 学习状态。 */
	let states = new Map()
	/** ruleId → FIFO 排队器。 */
	const queues = new Map()
	/** 监听器与定时器的 disposer。 */
	const disposers = []
	/** 设置快照。 */
	let snapshot = { enabled: false, rules: [], byId: new Map() }
	let snapshotAt = 0
	/** 上一次的规则表与签名，用于识别「用户改了配置」。 */
	let lastRules = new Map()
	const ruleSignatures = new Map()
	/** 是否有未落盘的状态变化。 */
	let dirty = false
	/** 最近一次失败分类结果，面板上直接显示。 */
	let lastFailure = null
	let tickTimer = null

	/**
	 * 读取设置快照（带 TTL），并在规则变化时对学习状态做一次增量调整。
	 * @returns 阀门设置。
	 */
	const settings = () => {
		const at = now()
		if (at - snapshotAt < SETTINGS_TTL_MS) return snapshot
		let document
		try {
			document = readSettings()
		} catch (error) {
			warn(`throttle: 读取设置失败：${error instanceof Error ? error.message : String(error)}`)
			document = {}
		}
		const next = rateLimitSettings(document)
		const byId = new Map(next.rules.map((rule) => [rule.id, rule]))
		// 规则被移除：状态与排队器一起清掉，排队者放行（不再假装有一个不存在的限流器）。
		for (const id of lastRules.keys()) {
			if (byId.has(id)) continue
			states.delete(id)
			const queue = queues.get(id)
			if (queue !== undefined) {
				for (const item of queue.items.splice(0)) {
					item.signal?.removeEventListener?.('abort', item.onAbort)
					item.resolve(null)
				}
				queues.delete(id)
			}
			ruleSignatures.delete(id)
			dirty = true
		}
		for (const [id, rule] of byId) {
			const signature = signatureOf(rule)
			const previous = lastRules.get(id)
			const state = states.get(id)
			if (previous !== undefined && state !== undefined && ruleSignatures.get(id) !== signature) {
				states.set(id, reconcileState(state, previous, rule, at))
				dirty = true
			}
			ruleSignatures.set(id, signature)
		}
		lastRules = byId
		snapshot = { enabled: next.enabled, rules: next.rules, byId }
		snapshotAt = at
		return snapshot
	}

	/**
	 * 用户改了规则配置后，把变化映射到已有学习状态。
	 * @param state - 旧状态。
	 * @param previous - 旧规则。
	 * @param rule - 新规则。
	 * @param at - 当前时间。
	 * @returns 新状态。
	 */
	const reconcileState = (state, previous, rule, at) => {
		let next = { ...state, safety: rule.safety }
		if (previous.mode !== rule.mode || previous.unlimited !== rule.unlimited) {
			next = { ...next, probe: null, lastProbeAt: 0, probeBackoffMs: 0, probeFailures: 0 }
		}
		if (rule.mode === 'fixed') {
			// 明确值覆盖学习值；未启用的闸门保持不变。
			next = applyLimitSignal(next, rule.limits, at, rule.gates)
		} else if (previous.start?.rpm !== rule.start.rpm || previous.start?.tpm !== rule.start.tpm) {
			const prior = priorOf(rule)
			next = {
				...next,
				prior,
				learned: { ...prior },
				ceiling: { ...prior },
				probe: null,
				lastGrowAt: 0,
				probeBackoffMs: 0,
				probeFailures: 0,
			}
		}
		if (rule.probe !== true) {
			next = { ...next, probe: null, probeBackoffMs: 0, probeFailures: 0 }
		}
		return next
	}

	/**
	 * 取（或建）一条规则的状态。
	 * @param rule - 规则。
	 * @returns 规则状态。
	 */
	const stateFor = (rule) => {
		const existing = states.get(rule.id)
		if (existing !== undefined) {
			// 规则配置可能在状态建立后变化；这里顺手更新安全系数。
			if (existing.safety !== rule.safety) return commit(rule.id, { ...existing, safety: rule.safety })
			return existing
		}
		const created = createRouteState({
			provider: rule.id,
			model: '*',
			prior: priorOf(rule),
			safety: rule.safety,
			now: now(),
		})
		states.set(rule.id, created)
		return created
	}

	/**
	 * 写回一条规则状态。
	 * @param id - 规则 id。
	 * @param next - 新状态。
	 * @returns 新状态。
	 */
	const commit = (id, next) => {
		states.set(id, next)
		dirty = true
		return next
	}

	/** 把状态落盘（失败只告警，限流不能因为磁盘问题停摆）。 */
	const persist = () => {
		if (!dirty) return
		const ok = writeThrottleState(stateFile, [...states.values()], now())
		if (ok) dirty = false
	}

	/**
	 * 判断一条规则是否命中 provider route。
	 * @param rule - 规则。
	 * @param provider - 路由 id。
	 * @returns 命中强度（0 = 不命中）。
	 */
	const matchScore = (rule, provider) => {
		if (typeof provider !== 'string' || provider === '') return 0
		if (rule.match.kind === 'vendor') {
			return resolveVendor(provider) === rule.match.vendorId ? 1 : 0
		}
		const key = provider.toLowerCase()
		const value = rule.match.value.toLowerCase()
		if (rule.match.mode === 'exact') return key === value ? 3 : 0
		if (!key.startsWith(value)) return 0
		// 前缀规则按长度区分：更长、更具体的规则优先。
		return 2 + value.length / 1000
	}

	/**
	 * 找一条最具体的规则。
	 * @param provider - 路由 id。
	 * @param options - `{ enabledOnly?: boolean }`；默认只看启用中的规则。
	 * @returns 规则或 null。
	 */
	const ruleFor = (provider, options = {}) => {
		const enabledOnly = options.enabledOnly !== false
		const current = settings()
		if (enabledOnly && current.enabled !== true) return null
		let best = null
		let bestScore = 0
		for (const rule of current.rules) {
			if (enabledOnly && rule.enabled !== true) continue
			const score = matchScore(rule, provider)
			if (score > bestScore) {
				best = rule
				bestScore = score
			}
		}
		return best
	}

	/* ── 排队器 ──────────────────────────────────────────────────────────── */

	/** @param ruleId - 规则 id。 @returns 该规则的排队器（按需创建）。 */
	const queueFor = (ruleId) => {
		let queue = queues.get(ruleId)
		if (queue === undefined) {
			queue = { items: [], pumping: false }
			queues.set(ruleId, queue)
		}
		return queue
	}

	/**
	 * 取一个排队条目（立刻可放行时同样走这里，只是不等待）。
	 * @param ruleId - 规则 id。
	 * @param need - 入账 token。
	 * @param signal - 取消信号（可选）。
	 * @returns 放行后的凭据，或抛 `ThrottleError`。
	 */
	const acquire = (ruleId, need, signal) =>
		new Promise((resolve, reject) => {
			const queue = queueFor(ruleId)
			const at = now()
			const item = {
				need,
				enqueuedAt: at,
				resolve,
				reject,
				signal,
				cancelled: false,
				onAbort: undefined,
			}
			if (queue.items.length >= MAX_QUEUE_DEPTH) {
				reject(
					new ThrottleError(
						'THROTTLE_QUEUE_FULL',
						`限流队列已满（${String(MAX_QUEUE_DEPTH)} 个请求在等），本次请求未排队。请稍后重试，或把大任务拆小。`,
					),
				)
				return
			}
			if (signal !== undefined && typeof signal.addEventListener === 'function') {
				if (signal.aborted === true) {
					reject(new ThrottleError('ABORTED', '请求在排队前被取消。'))
					return
				}
				item.onAbort = () => {
					item.cancelled = true
				}
				signal.addEventListener('abort', item.onAbort, { once: true })
			}
			queue.items.push(item)
			void pump(ruleId)
		})

	/**
	 * 串行推进一条规则的队列：队头不满足准入就等，满足就放行，直到队列空。
	 * @param ruleId - 规则 id。
	 */
	const pump = async (ruleId) => {
		const queue = queueFor(ruleId)
		if (queue.pumping) return
		queue.pumping = true
		try {
			while (queue.items.length > 0) {
				const head = queue.items[0]
				if (head.cancelled === true || head.signal?.aborted === true) {
					queue.items.shift()
					head.signal?.removeEventListener?.('abort', head.onAbort)
					head.reject(new ThrottleError('ABORTED', '请求在排队时被取消。'))
					continue
				}
				const current = settings()
				const rule = current.byId.get(ruleId)
				if (current.enabled !== true || rule === undefined || rule.enabled !== true) {
					// 规则被关掉或移除：排队者直接放行，不让一个不存在的限流器扣着请求。
					queue.items.shift()
					head.signal?.removeEventListener?.('abort', head.onAbort)
					head.resolve(null)
					continue
				}
				const at = now()
				const state = pruneWindow(stateFor(rule), at)
				const targets = resolveTargets(rule, state, at)
				const plan = planAdmission(state, at, head.need, targets)
				if (plan.admitted === true) {
					queue.items.shift()
					head.signal?.removeEventListener?.('abort', head.onAbort)
					const applied = applyAdmission(state, at, head.need)
					let next = applied.state
					if (plan.oversize === true) next = { ...next, oversizeCount: next.oversizeCount + 1 }
					commit(ruleId, next)
					head.resolve(applied.ticket)
					continue
				}
				const waited = at - head.enqueuedAt
				if (waited >= rule.queueTimeoutMs) {
					queue.items.shift()
					head.signal?.removeEventListener?.('abort', head.onAbort)
					commit(ruleId, { ...state, timeoutCount: state.timeoutCount + 1, updatedAt: at })
					head.reject(
						new ThrottleError(
							'THROTTLE_QUEUE_TIMEOUT',
							`已排队 ${String(Math.round(waited / 1000))} 秒仍未放行（${reasonLabel(plan.reason)}），建议把大任务拆小后重试。`,
						),
					)
					continue
				}
				const wait = Math.min(plan.waitMs > 0 ? plan.waitMs : POLL_MS, POLL_MS, rule.queueTimeoutMs - waited)
				await sleep(Math.max(20, wait))
			}
		} finally {
			queue.pumping = false
			if (queue.items.length > 0) void pump(ruleId)
		}
	}

	/* ── 闸门 ────────────────────────────────────────────────────────────── */

	/**
	 * 准入一次模型请求。
	 * @param input - `{ provider, model, request, signal }`。
	 * @returns 凭据，或 `null`（不需要治理）。
	 */
	const admit = async (input) => {
		const settingsNow = settings()
		if (settingsNow.enabled !== true) return null
		const rule = ruleFor(input.provider)
		if (rule === null) return null
		const state = stateFor(rule)
		// 先记「请求来过」：这是「发挥速率」分母。排队/拒绝的请求也是真实需求，
		// 不能被“只记放行”抹掉，否则限流越紧、面板反而越像 100%。
		const at = now()
		const pruned = pruneWindow(state, at)
		commit(rule.id, {
			...pruned,
			arrivals: [...(Array.isArray(pruned.arrivals) ? pruned.arrivals : []), at],
		})
		const need = needTokens(input.request, pruned)
		const ticket = await acquire(rule.id, need, input.signal)
		if (ticket === null) return null
		return { ...ticket, ruleId: rule.id, provider: input.provider }
	}

	/**
	 * 结清一次请求：记录真实用量、分类失败、唤醒队列。
	 * @param ticket - `admit` 发出的凭据。
	 * @param outcome - `{ usage, failure, ok }`。
	 */
	const release = (ticket, outcome) => {
		if (ticket === null || typeof ticket !== 'object' || typeof ticket.ruleId !== 'string') return
		const settingsNow = settings()
		const rule = settingsNow.byId.get(ticket.ruleId)
		if (rule === undefined) return
		const at = now()
		let next = pruneWindow(stateFor(rule), at)
		if (outcome.failure !== undefined) {
			const classified = classifyFailure(outcome.failure)
			lastFailure = {
				...classified,
				guidance: failureGuidance(classified.kind),
				at,
				ruleId: rule.id,
				ruleLabel: rule.label,
			}
			if (classified.kind === 'rate-limit') {
				next = applyRateLimit(next, at, { cooldownCapMs: rule.cooldownCapMs, gates: rule.gates })
			}
		}
		next = applyCompletion(next, ticket, {
			usage: outcome.usage,
			ok: outcome.ok === true,
			now: at,
		})
		if (next.inFlight === 0 && settingsNow.enabled === true && rule.enabled === true) {
			next = applyGrowth(next, at, {
				mode: rule.mode,
				gates: rule.gates,
				probe: rule.probe,
				probePace: rule.probePace,
			})
		}
		commit(rule.id, next)
		if (queues.has(rule.id)) void pump(rule.id)
	}

	/** 定时维护：每日衰减、恢复增长、落盘。 */
	const tick = () => {
		const at = now()
		const settingsNow = settings()
		if (settingsNow.enabled === true) {
			for (const [id, state] of states) {
				const rule = settingsNow.byId.get(id)
				if (rule === undefined || rule.enabled !== true) continue
				const pruned = pruneWindow(state, at)
				let next = applyDailyUpkeep(pruned, at)
				next = applyGrowth(next, at, {
					mode: rule.mode,
					gates: rule.gates,
					probe: rule.probe,
					probePace: rule.probePace,
				})
				if (next !== pruned) {
					states.set(id, next)
					dirty = true
				} else if (pruned !== state) {
					// 窗口滑出只是瞬时事实，不落盘：否则空闲时也会每 5 秒写一次文件。
					states.set(id, pruned)
				}
			}
		}
		persist()
	}

	/**
	 * 面板用的状态快照。
	 * @param extra - 由宿主补上的字段（例如 `retryHint` / `governedRoutes` / `routesByRule`）。
	 * @returns 只读状态。
	 */
	const status = (extra = {}) => {
		const at = now()
		const settingsNow = settings()
		const routesByRule =
			extra.routesByRule !== null && typeof extra.routesByRule === 'object' ? extra.routesByRule : {}
		const rules = []
		for (const rule of settingsNow.rules) {
			const liveState = states.get(rule.id)
			const effective = { ...rule, enabled: settingsNow.enabled === true && rule.enabled === true }
			const state =
				liveState === undefined
					? createRouteState({ provider: rule.id, model: '*', prior: priorOf(rule), safety: rule.safety, now: at })
					: pruneWindow(liveState, at)
			const fields = statusOf(state, effective, at)
			const routes = Array.isArray(routesByRule[rule.id]) ? routesByRule[rule.id] : []
			rules.push({
				...fields,
				queued: queues.get(rule.id)?.items.length ?? 0,
				id: rule.id,
				label: rule.label,
				mode: rule.mode,
				enabled: effective.enabled,
				limits: rule.limits,
				start: rule.start,
				probeEnabled: rule.probe,
				probePace: rule.probePace,
				maxConcurrent: rule.concurrency,
				cooldownCapMs: rule.cooldownCapMs,
				queueTimeoutMs: rule.queueTimeoutMs,
				routes,
				live: liveState !== undefined,
			})
		}
		const live = rules.filter((rule) => rule.live).sort((left, right) => right.updatedAt - left.updatedAt)
		const active = live[0] ?? null
		let queued = 0
		for (const queue of queues.values()) queued += queue.items.length
		const cooling = live.filter((rule) => rule.cooldownRemainingMs > 0).length
		const today429 = live.reduce((sum, rule) => sum + (rule.daily429 ?? 0), 0)
		const first = active ?? rules[0] ?? null
		return {
			enabled: settingsNow.enabled,
			// 新旧字段同时提供：新 UI 用 rules，旧测试与旧状态面板继续读 active / routes。
			rules,
			active,
			routes: live,
			totals: {
				rules: rules.length,
				enabled: rules.filter((rule) => rule.enabled).length,
				queued,
				cooling,
				today429,
			},
			badge: active?.badge ?? (settingsNow.enabled === true ? 'idle' : 'off'),
			mode: first?.mode ?? 'dynamic',
			probeEnabled: first?.probeEnabled ?? false,
			probePace: first?.probePace ?? PROBE_PACE_DEFAULT,
			safety: first?.safety ?? 0.7,
			maxConcurrent: first?.maxConcurrent ?? 2,
			cooldownCapMs: first?.cooldownCapMs ?? 600_000,
			queueTimeoutMs: first?.queueTimeoutMs ?? MAX_QUEUE_WAIT_MS,
			queueDepth: MAX_QUEUE_DEPTH,
			queued,
			cooling,
			today429,
			windowMs: WINDOW_MS,
			lastFailure,
			...extra,
		}
	}

	/**
	 * 重置学习状态（用户唯一能清掉一次误判的入口）。
	 * @param ruleId - 规则 id；空串表示全部。
	 * @param extra - 由宿主补上的字段。
	 * @returns 重置后的状态快照。
	 */
	const reset = (ruleId = '', extra = {}) => {
		if (ruleId !== null && typeof ruleId === 'object') {
			extra = ruleId
			ruleId = ''
		}
		const at = now()
		const settingsNow = settings()
		for (const [id, state] of states) {
			if (ruleId !== '' && id !== ruleId) continue
			const rule = settingsNow.byId.get(id)
			states.set(id, resetLearning({ ...state, safety: rule?.safety ?? state.safety }, at))
		}
		if (ruleId === '' || lastFailure?.ruleId === ruleId) lastFailure = null
		dirty = true
		persist()
		return status(extra)
	}

	/* ── 接线 ────────────────────────────────────────────────────────────── */

	/**
	 * 把一次请求包成「先排队、再放行、全程透传」的 async iterable。
	 * @param request - `GenerateOptions`。
	 * @param next - waterfall 的续接回调。
	 * @returns async iterable。
	 */
	const gate = (request, next) => {
		const provider = request.provider
		const model = request.model
		const signal = request.signal
		return (async function* gated() {
			let ticket
			try {
				ticket = await admit({ provider, model, request, signal })
			} catch (error) {
				if (error instanceof ThrottleError) {
					if (error.code === 'ABORTED') {
						yield {
							type: 'finish',
							reason: { kind: 'aborted', failure: { code: 'ABORTED', message: error.message } },
						}
						return
					}
					// 队列拒绝/超时：给出明确错误，让上层 agent 自己决定，不静默丢弃。
					yield {
						type: 'finish',
						reason: { kind: 'error', failure: { code: error.code, message: error.message } },
					}
					return
				}
				throw error
			}
			if (ticket === null) {
				yield* asAsyncIterable(next(request))
				return
			}
			if (signal?.aborted === true) {
				release(ticket, { usage: undefined, failure: undefined, ok: false })
				yield {
					type: 'finish',
					reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求在放行后被取消。' } },
				}
				return
			}
			const iterator = asAsyncIterable(next(request))[Symbol.asyncIterator]()
			let usage
			let failure
			let ok = false
			try {
				while (true) {
					const step = await iterator.next()
					if (step.done === true) break
					let chunk = step.value
					if (chunk !== null && typeof chunk === 'object') {
						if (chunk.type === 'usage') usage = chunk.usage
						if (chunk.type === 'finish') {
							const reason = chunk.reason
							if (reason?.kind === 'error') {
								const normalized = normalizeFinishFailure(reason.failure)
								failure = normalized.failure
								if (normalized.failure !== reason.failure) {
									chunk = { ...chunk, reason: { ...reason, failure: normalized.failure } }
								}
							}
							ok = reason?.kind === 'stop' || reason?.kind === 'tool-calls' || reason?.kind === 'max-tokens'
						}
					}
					yield chunk
				}
			} finally {
				try {
					await iterator.return?.()
				} catch {
					// 迭代器关闭失败不改变已经发生的用量与失败事实。
				}
				release(ticket, { usage, failure, ok })
			}
		})()
	}

	/**
	 * 注册 `llm/stream` 闸门与维护定时器。
	 * @param ctx - 插件上下文（任何能注册监听器的 fiber 都可以）。
	 */
	const attach = (ctx) => {
		restore()
		const listener = (request, next) => {
			const current = settings()
			if (current.enabled !== true) return next(request)
			if (ruleFor(request?.provider) === null) return next(request)
			return gate(request, next)
		}
		if (typeof ctx.on === 'function') {
			disposers.push(ctx.on('llm/stream', listener))
		} else {
			// A context without an event bus (a stub host, or a future dsh that moved
			// the listener API) still gets the status/reset routes: the valve's
			// controls must not disappear just because its gate could not attach.
			warn('throttle: 当前上下文不能注册 llm/stream 监听器，阀门只提供状态与重置接口。')
		}
		const timer = setInterval(() => {
			try {
				tick()
			} catch (error) {
				warn(`throttle: 定时维护失败：${error instanceof Error ? error.message : String(error)}`)
			}
		}, TICK_MS)
		if (typeof timer.unref === 'function') timer.unref()
		tickTimer = timer
		disposers.push(() => clearInterval(timer))
	}

	/** 读回历史状态：新格式按规则 id，旧格式按路由归到命中的规则。 */
	const restore = () => {
		const settingsNow = settings()
		try {
			const loaded = loadThrottleState(stateFile, { preset: 'mid', safety: 0.7, now: now() })
			const byRule = new Map()
			for (const state of loaded) {
				if (state.model === '*' && settingsNow.byId.has(state.provider)) {
					byRule.set(state.provider, state)
					continue
				}
				for (const rule of settingsNow.rules) {
					if (matchScore(rule, state.provider) === 0) continue
					const existing = byRule.get(rule.id)
					if (existing === undefined || state.updatedAt > existing.updatedAt) {
						byRule.set(rule.id, { ...state, provider: rule.id, model: '*' })
					}
					break
				}
			}
			states = new Map()
			for (const [id, state] of byRule) {
				const rule = settingsNow.byId.get(id)
				if (rule === undefined) continue
				states.set(id, { ...state, prior: priorOf(rule), safety: rule.safety })
			}
		} catch (error) {
			warn(`throttle: 读取学习状态失败，按先验重新开始：${error instanceof Error ? error.message : String(error)}`)
			states = new Map()
		}
	}

	/** 释放监听器与定时器。 */
	const dispose = () => {
		persist()
		if (tickTimer !== null) clearInterval(tickTimer)
		tickTimer = null
		for (const disposeOne of disposers.splice(0)) {
			try {
				disposeOne()
			} catch {
				// 一个已经失效的 disposer 不值得让卸载失败。
			}
		}
	}

	return { attach, admit, release, status, reset, dispose, tick, ruleFor, isQianfanProvider }
}

/**
 * 把任意「async iterable 或 Promise<async iterable>」收敛成 async iterable。
 *
 * waterfall 的 `next()` 通常同步返回，但也可能是 Promise（另一层中间件包成了
 * async 函数），两种都要能消费。
 * @param value - 待消费的值。
 * @returns async iterable。
 */
function asAsyncIterable(value) {
	if (value !== null && typeof value === 'object' && typeof value[Symbol.asyncIterator] === 'function') return value
	return (async function* unwrap() {
		const resolved = await value
		if (resolved !== null && typeof resolved === 'object' && typeof resolved[Symbol.asyncIterator] === 'function') {
			yield* resolved
			return
		}
		if (resolved !== null && typeof resolved === 'object' && typeof resolved[Symbol.iterator] === 'function') {
			yield* resolved
		}
	})()
}

/**
 * 把「其实是限流、却被标成额度」的失败改成 DSH 认识的可重试码。
 *
 * 百度千帆 Token Plan 真实返回的是 HTTP 429：
 * `{"code":"token_plan_person_rate_limit_exceeded","type":"quota_exceeded"}`。
 * 适配器按 `type`/正文归类时会给出 `QUOTA`，而 `QUOTA` 不在 `dsh-llm-retry` 的默认
 * `retryableCodes` 里 —— 于是一次普通的限流直接终结整轮对话，这既不符合平台的语义
 * （限流就是"稍后再试"），也不符合用户的预期。
 *
 * 因此这里只做一件事：**经由本阀门治理的路由**上，把被判定为限流的失败码改写为
 * `RATE_LIMIT`（缺 `status` 时补 429），让 DSH 自己的重试策略带着退避去重试；
 * `message` / `status` / `providerRetryAfterMs` 一律原样保留。真正的额度耗尽
 * （`insufficient quota` 之类）不在此列，仍然不可重试 —— 那条路重试也没有意义。
 * @param failure - stream 终止 chunk 里的 `LlmFailure`。
 * @returns `{ failure }`：要么原对象，要么一个改了码的副本。
 */
function normalizeFinishFailure(failure) {
	if (failure === null || typeof failure !== 'object') return { failure }
	if (failure.code === 'RATE_LIMIT') return { failure }
	if (classifyFailure(failure).kind !== 'rate-limit') return { failure }
	return {
		failure: {
			...failure,
			code: 'RATE_LIMIT',
			...(Number.isInteger(failure.status) ? {} : { status: 429 }),
		},
	}
}

/** @param reason - 准入等待的原因。 @returns 中文短语。 */
function reasonLabel(reason) {
	if (reason === 'rpm') return '每分钟请求数已满'
	if (reason === 'tpm') return '每分钟 token 已满'
	if (reason === 'concurrency') return '并发已满'
	if (reason === 'cooldown') return '平台 429 冷却中'
	return '上游闸门未放行'
}
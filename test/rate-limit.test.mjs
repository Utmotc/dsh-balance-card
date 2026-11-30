/**
 * 多厂商 TPM / RPM 限流自检（纯算法 + 控制器）。
 *
 * Run: node test/rate-limit.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	applyGrowth,
	applyLimitSignal,
	applyRateLimit,
	createRouteState,
	planAdmission,
	resolveTargets,
} from '../lib/throttle.js'
import { createThrottleHost, rateLimitSettings } from '../lib/throttle-host.js'

const DIR = mkdtempSync(join(tmpdir(), 'dsh-rate-limit-test-'))
const MINUTE = 60_000
process.on('exit', () => {
	try {
		rmSync(DIR, { recursive: true, force: true })
	} catch {
		// 临时目录残留不值得让测试失败。
	}
})

const rule = (overrides = {}) => ({
	id: 'alpha',
	label: 'Alpha',
	match: { kind: 'route', mode: 'prefix', value: 'alpha-' },
	enabled: true,
	mode: 'fixed',
	gates: { rpm: true, tpm: true },
	limits: { rpm: 6, tpm: 30_000 },
	start: { preset: 'balanced', rpm: 6, tpm: 30_000 },
	safety: 0.7,
	probe: false,
	probePace: 'normal',
	concurrency: 2,
	cooldownCapMs: 600_000,
	queueTimeoutMs: 180_000,
	...overrides,
})

const documentOf = (rules) => ({
	tools: {
		rateLimit: { enabled: true, rules: Object.fromEntries(rules.map((entry) => [entry.id, entry])) },
	},
})

const request = (provider) => ({
	provider,
	model: 'm',
	messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
	maxTokens: 64,
})

async function* streamOf(usage = { inputTokens: 10, outputTokens: 5 }) {
	yield { type: 'usage', usage }
	yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* rateLimited() {
	yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: '429' } } }
}

const collect = async (iterable) => {
	const chunks = []
	for await (const chunk of iterable) chunks.push(chunk)
	return chunks
}

/* ── 1. 只限一项：未启用的闸门不参与准入 ─────────────────────────────── */

{
	const state = createRouteState({ provider: 'a', model: 'm', prior: { rpm: 6, tpm: 30_000 } })
	const onlyRpm = resolveTargets(
		{ mode: 'fixed', gates: { rpm: true, tpm: false }, limits: { rpm: 2, tpm: 30_000 }, concurrency: 1 },
		state,
		0,
	)
	assert.equal(onlyRpm.rpm, 2)
	assert.equal(onlyRpm.tpm, null, '只限 RPM 时 TPM 目标为 null')
	const big = planAdmission(state, 0, 1_000_000, onlyRpm)
	assert.equal(big.admitted, true, 'TPM 目标为 null 时超大请求不会绕过 TPM 后被拦住')

	const onlyTpm = resolveTargets(
		{ mode: 'fixed', gates: { rpm: false, tpm: true }, limits: { rpm: 2, tpm: 30_000 }, concurrency: 1 },
		state,
		0,
	)
	assert.equal(onlyTpm.rpm, null)
	assert.equal(onlyTpm.tpm, 30_000)

	const limited = applyRateLimit(state, 0, { cooldownCapMs: 600_000, gates: { rpm: false, tpm: true } })
	assert.equal(limited.learned.rpm, state.learned.rpm, '只限 TPM 时 429 不改 RPM 学习值')
	assert.ok(limited.learned.tpm < state.learned.tpm, '只限 TPM 时 429 仍折半 TPM')

	const signal = applyLimitSignal(state, { rpm: 7, tpm: 40_000 }, 0, { rpm: true, tpm: false })
	assert.equal(signal.learned.rpm, 7)
	assert.equal(signal.learned.tpm, state.learned.tpm, '只限 RPM 时明确值不覆盖 TPM')

	const grown = applyGrowth(
		{ ...state, learned: { rpm: 2, tpm: 8_000 }, ceiling: { rpm: 6, tpm: 30_000 }, cleanSince: 0, lastGrowAt: 0, cooldownUntil: 0 },
		10 * MINUTE,
		{ mode: 'dynamic', gates: { rpm: false, tpm: true }, probe: false },
	)
	assert.equal(grown.learned.rpm, 2, '只限 TPM 时 RPM 不自动增长')
	console.log('1 ok: 只限 RPM / 只限 TPM 的闸门独立，惩罚与恢复不串项')
}

/* ── 2. 规则隔离、固定值与 429 冷却 ─────────────────────────────────── */

{
	const clock = { at: 1_000_000 }
	let doc = documentOf([
		rule({ id: 'alpha', limits: { rpm: 1, tpm: 1_000_000 }, concurrency: 1 }),
		rule({ id: 'beta', match: { kind: 'route', mode: 'prefix', value: 'beta-' }, limits: { rpm: 100, tpm: 1_000_000 }, concurrency: 2 }),
	])
	const host = createThrottleHost({
		readSettings: () => doc,
		stateFile: join(DIR, 'state.json'),
		now: () => clock.at,
		sleep: async (ms) => {
			clock.at += Math.max(1, ms)
		},
	})
	const listeners = []
	host.attach({
		on: (name, fn) => {
			listeners.push(fn)
			return () => {}
		},
	})
	const gate = (provider, stream = streamOf) => listeners[0](request(provider), () => stream())

	await collect(gate('alpha-one'))
	await collect(gate('beta-one'))
	assert.equal(host.status().rules.find((entry) => entry.id === 'alpha').used.requests, 1)
	assert.equal(host.status().rules.find((entry) => entry.id === 'beta').used.requests, 1)

	// alpha 的 429 只冷却 alpha；beta 立刻放行。
	await collect(gate('alpha-one', rateLimited))
	const after429 = host.status()
	assert.ok(after429.rules.find((entry) => entry.id === 'alpha').cooldownRemainingMs > 0)
	assert.equal(after429.rules.find((entry) => entry.id === 'beta').cooldownRemainingMs, 0)
	const before = clock.at
	await collect(gate('beta-two'))
	assert.equal(clock.at, before, 'beta 不被 alpha 的冷却影响')

	// 固定值不因 429 改变 targets；冷却结束后仍按填写的 1 RPM。
	assert.equal(after429.rules.find((entry) => entry.id === 'alpha').targets.rpm, 1)
	assert.equal(after429.rules.find((entry) => entry.id === 'alpha').limits.rpm, 1)
	host.dispose()
	console.log('2 ok: 规则隔离、同一规则内共享、固定值不被 429 改写')
}

/* ── 3. 匹配优先级与新增/移除规则 ───────────────────────────────────── */

{
	const clock = { at: 2_000_000 }
	let doc = documentOf([
		rule({ id: 'prefix', match: { kind: 'route', mode: 'prefix', value: 'gw-' } }),
		rule({ id: 'exact', match: { kind: 'route', mode: 'exact', value: 'gw-main' } }),
	])
	const host = createThrottleHost({
		readSettings: () => doc,
		stateFile: join(DIR, 'state-2.json'),
		now: () => clock.at,
		sleep: async () => {},
	})
	assert.equal(host.ruleFor('gw-main').id, 'exact', '精确匹配优先于前缀')
	assert.equal(host.ruleFor('gw-second').id, 'prefix')
	assert.equal(host.ruleFor('other'), null)
	assert.equal(host.ruleFor('gw-main', { enabledOnly: false }).id, 'exact', '状态页可以在关闭时仍显示命中的规则')

	// 移除规则后，匹配立即失效，不需要重启。
	doc = documentOf([rule({ id: 'prefix', match: { kind: 'route', mode: 'prefix', value: 'gw-' } })])
	clock.at += 3_000
	assert.equal(host.ruleFor('gw-main').id, 'prefix')
	host.dispose()
	console.log('3 ok: 精确 > 前缀匹配；规则移除后立即失效')
}

/* ── 4. 设置收敛：新文档与旧千帆文档都有一条确定规则 ───────────────────── */

{
	const parsed = rateLimitSettings(documentOf([rule({ id: 'x', match: { kind: 'vendor', vendorId: 'deepseek' } })]))
	assert.equal(parsed.enabled, true)
	assert.equal(parsed.rules.length, 1)
	assert.equal(parsed.rules[0].id, 'x')

	const legacy = rateLimitSettings({
		throttleEnabled: true,
		throttleMode: 'manual',
		throttlePreset: 'low',
		throttleManual: { low: { rpm: 1, tpm: 1_000, concurrency: 1 } },
	})
	assert.equal(legacy.enabled, true)
	assert.equal(legacy.rules[0].id, 'baidu-qianfan')
	assert.equal(legacy.rules[0].mode, 'fixed')
	assert.equal(legacy.rules[0].limits.rpm, 1)
	console.log('4 ok: 新文档与旧千帆文档收敛到同一条规则模型')
}
/**
 * Cookie 合并纯函数自检。
 *
 * Run: node test/cookies.test.mjs
 */
import assert from 'node:assert/strict'
import { createCookieJar, mergeSetCookie, parseCookieHeader, formatCookieHeader } from '../lib/cookies.js'

const URL = 'https://console.bce.baidu.com/api/qianfan/charge/tokenPlanPersonal/resource'

{
	const entries = parseCookieHeader('a=1; b=two=2; bad; c=; d="quoted"')
	assert.deepEqual(entries, [
		{ name: 'a', value: '1' },
		{ name: 'b', value: 'two=2' },
		{ name: 'c', value: '' },
		{ name: 'd', value: '"quoted"' },
	])
	assert.equal(formatCookieHeader(entries), 'a=1; b=two=2; c=; d="quoted"')
	console.log('1 ok: Cookie 头解析保留等号与空值，丢弃非法片段')
}

{
	const merged = mergeSetCookie('a=1; b=2', ['b=3; Path=/; Domain=.baidu.com', 'c=4; Path=/api'], URL, 1_000)
	assert.equal(merged.changed, true)
	assert.equal(merged.cookie, 'a=1; b=3; c=4', '同名值替换，新值追加，未知值保留')
	assert.equal(mergeSetCookie('a=1', [], URL, 1_000).changed, false)
	console.log('2 ok: Set-Cookie 合并与未变化判定')
}

{
	const badDomain = mergeSetCookie('a=1; b=2', ['a=9; Domain=evil.example'], URL, 1_000)
	assert.equal(badDomain.changed, false)
	assert.equal(badDomain.cookie, 'a=1; b=2', '不匹配请求 host 的 Domain 必须忽略')

	const expired = mergeSetCookie('a=1; b=2', ['a=; Max-Age=0', 'b=2; Expires=Thu, 01 Jan 1970 00:00:01 GMT'], URL, 1_000)
	assert.equal(expired.changed, true)
	assert.equal(expired.cookie, '', 'Max-Age=0 与过去的 Expires 只删除同名项')
	console.log('3 ok: Domain 过滤与过期删除')
}

{
	const jar = createCookieJar('BDUSS=old; bce-session=s1')
	assert.equal(jar.capture(['bce-session=s2; Path=/; Domain=.baidu.com'], URL), true)
	assert.equal(jar.changed, true)
	assert.equal(jar.cookie, 'BDUSS=old; bce-session=s2')
	assert.equal(jar.original, 'BDUSS=old; bce-session=s1', 'original 用于写回前比对')
	assert.equal(jar.capture([], URL), false)
	console.log('4 ok: Cookie jar 保留 original 并累积变更')
}
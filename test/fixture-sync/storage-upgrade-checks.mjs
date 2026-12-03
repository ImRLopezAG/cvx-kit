import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
const { build } = createRequire(import.meta.url)('esbuild')

/** The legacy side is an immutable release archive, never a reimplementation of its guards. */
export async function storageUpgradeChecks({ context, ready, saveEvidence }) {
	const archive = mkdtempSync(join(tmpdir(), 'sync-rc21-'))
	const oldPage = await context.newPage(),
		newPage = await context.newPage()
	try {
		execFileSync('tar', ['-x', '-C', archive], {
			input: execFileSync('git', ['archive', '3812793d', 'src'], { maxBuffer: 16 * 1024 * 1024 }),
		})
		const oldBundle = await build({
			stdin: {
				contents: `import {registryRecoveryBrowser} from './test/fixture-sync/registry-recovery-browser.mjs'; import {indexedDbAdapter} from './src/sync/browser.ts'; import {deliveryQueue} from './src/sync/delivery.ts';globalThis.rc21={registryRecoveryBrowser,indexedDbAdapter,deliveryQueue}`,
				resolveDir: process.cwd(),
			},
			bundle: true,
			write: false,
			format: 'iife',
			platform: 'browser',
			nodePaths: [join(process.cwd(), 'node_modules')],
			plugins: [
				{
					name: 'actual-rc21',
					setup(b) {
						b.onResolve({ filter: /^(?:\.\.?\/)+src\// }, (args) => ({
							path: join(
								archive,
								'src',
								args.path
									.split('src/')
									.at(-1)
									.replace(/(?<!\.ts)$/, '.ts'),
							),
						}))
					},
				},
			],
		})
		await ready(oldPage)
		await oldPage.addScriptTag({ content: oldBundle.outputFiles[0].text })
		const name = 'mixed-rc21-' + crypto.randomUUID()
		await oldPage.evaluate(async (name) => {
			const f = await rc21.registryRecoveryBrowser({ name })
			await f.live()
			let online = false,
				sends = 0
			const q = rc21.deliveryQueue({
				storage: f.raw,
				scope: 'legacy',
				online: () => online,
				ledger: async (f) => f(),
				execute: async () => {
					sends++
					return 'old-must-not-send'
				},
			})
			q.register('rows\nwrite', {
				targets: new Set(['rows']),
				activate: (_a, _i, answer) => answer(),
				landed: async () => undefined,
				confirmed() {},
			})
			const reply = q.enqueue('rows\nwrite', 'x:write', { old: true })
			void reply.catch(() => {})
			await reply.stored
			globalThis.oldFixture = {
				f,
				q,
				go: () => {
					online = true
				},
				sends: () => sends,
			}
		}, name)
		await ready(newPage)
		const fresh = await newPage.evaluate(async (name) => {
			const raw = await syncTest.indexedDbAdapter({ name }),
				sends = []
			const options = {
				storage: raw,
				scope: 'legacy',
				retainOutcomes: true,
				ledger: async (f) => f(),
				online: () => true,
				execute: async (_ref, args) => {
					sends.push(args)
					return { real: 'new-result' }
				},
			}
			const q = syncTest.deliveryQueue(options)
			q.register('rows\nwrite', {
				targets: new Set(['rows']),
				activate: (_a, _i, answer) => answer(),
				landed: async () => undefined,
				confirmed() {},
			})
			const reply = q.enqueue('rows\nwrite', 'x:write', { fresh: true })
			await reply.stored
			await q.flush()
			const result = await reply
			// Leave one genuine peer result for the old code to try to consume/delete.
			const abandoned = syncTest.deliveryQueue({
				...options,
				storage: { ...raw, channel: undefined },
				online: () => false,
			})
			abandoned.register('rows\nwrite', {
				targets: new Set(['rows']),
				activate: (_a, _i, answer) => answer(),
				landed: async () => undefined,
				confirmed() {},
			})
			const forgotten = abandoned.enqueue('rows\nwrite', 'x:write', { abandoned: true })
			void forgotten.catch(() => {})
			await forgotten.stored
			abandoned.closeStoredCallers()
			await abandoned.close()
			await q.flush()
			globalThis.newFixture = { raw, q }
			return {
				sends,
				result,
				retained: await raw.outbox('legacy', (s) => s.entries.filter((r) => r.settled)),
			}
		}, name)
		const old = await oldPage.evaluate(async () => {
			const { f, q } = oldFixture
			await new Promise((r) => setTimeout(r, 50))
			oldFixture.go()
			let error
			try {
				await q.flush()
			} catch (cause) {
				error = { reason: cause.reason, message: cause.message }
			}
			let readError
			try {
				await f.raw.outbox('legacy', (s) => {
					s.entries = []
				})
			} catch (cause) {
				readError = { reason: cause.reason }
			}
			return {
				sends: oldFixture.sends(),
				status: f.rows.utils.getState().status,
				writes: f.rows.utils.getWriteState(),
				error,
				readError,
			}
		})
		const after = await newPage.evaluate(() =>
			newFixture.raw.outbox('legacy', (s) => s.entries.filter((r) => r.settled)),
		)
		assert.equal(old.sends, 0)
		assert.equal(old.status, 'stale')
		assert.equal(old.writes.storageUnavailable, true)
		assert.equal(old.readError.reason, 'unsupported')
		assert.deepEqual(fresh.result, { real: 'new-result' })
		assert.equal(fresh.sends.filter((r) => r.old).length, 1)
		assert.equal(fresh.sends.filter((r) => r.fresh).length, 1)
		assert.equal(fresh.retained.length, 1)
		assert.deepEqual(after, fresh.retained)
		saveEvidence('phase27d-upgrade', [{ release: '3812793d', old, fresh, after }])
		return true
	} finally {
		await oldPage
			.evaluate(async () => {
				if (globalThis.oldFixture) {
					oldFixture.q.closeStoredCallers()
					await oldFixture.q.close()
					await oldFixture.f.close()
				}
			})
			.catch(() => {})
		await newPage
			.evaluate(async () => {
				if (globalThis.newFixture) {
					newFixture.q.closeStoredCallers()
					await newFixture.q.close()
					await newFixture.raw.close()
				}
			})
			.catch(() => {})
		await oldPage.close()
		await newPage.close()
		rmSync(archive, { recursive: true, force: true })
	}
}

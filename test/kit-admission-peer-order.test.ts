// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { captureAdmission } from '../src/sync/admission'
import { canAdmit, clientBoundary } from '../src/sync/client'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { memoryAdapter, type SyncPersistence } from '../src/sync/persistence'
import { nativeClient } from './fixture-sync/native-client'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function until(check: () => boolean, label: string) {
	for (let i = 0; i < 100 && !check(); i++) await tick()
	expect(check(), label).toBe(true)
}
function gate() {
	let release!: () => void
	const promise = new Promise<void>((resolve) => {
		release = resolve
	})
	return { promise, release }
}

for (const sdk of ['simple', 'react'] as const)
	for (const timing of ['already-sent', 'claim-during-refusal'] as const)
		test(`${sdk}: identity refusal preserves peer ordering (${timing})`, async () => {
			const net = nativeClient(sdk),
				raw = memoryAdapter()
			const boundary = clientBoundary(net.client)
			if (!('onUpdate' in boundary)) throw new Error('Expected normalized client boundary')
			const stop = boundary.onUpdate(
				makeFunctionReference<'query'>('peer-order:rows'),
				{},
				() => {},
			)
			const refusal = gate(),
				peerResult = gate(),
				currentResult = gate()
			let online = false,
				peerOnline = false,
				armed = false,
				gated = false
			let peerCalls = 0,
				currentCalls = 0,
				oldCode: string | undefined
			// Pause before entering the atomic callback: a peer must remain free to commit.
			const storage: SyncPersistence = {
				...raw,
				async outbox(scope, change, select) {
					if (armed && select?.ids?.length) {
						armed = false
						gated = true
						await refusal.promise
					}
					return raw.outbox!(scope, change, select)
				},
			}
			const definition: DeliveryDefinition = {
				targets: new Set(['rows']),
				activate: (_args, _id, answer) => answer(),
				landed: async () => undefined,
				confirmed: () => {},
			}
			const first = deliveryQueue({
				storage,
				scope: 'A',
				online: () => online,
				ledger: (f) => f(),
				execute: async () => {
					currentCalls++
					await currentResult.promise
					return null
				},
				retryMs: 100000,
			})
			first.register('rows', definition)
			const request = (initial: boolean) =>
				captureAdmission({
					client: net.client,
					scope: 'A',
					generation: 0,
					current: () => true,
					displayPermitted: true,
					initial,
				})
			const old = first.enqueue('rows', 'peer-order:write', {}, undefined, request(true))
			void old.catch((error: { code?: string }) => {
				oldCode = error.code
			})
			await old.stored
			const oldId = (await raw.outbox!('A', (state) => state.entries))[0]!.id
			const peer = deliveryQueue({
				storage: raw,
				scope: 'A',
				online: () => peerOnline,
				ledger: (f) => f(),
				execute: async () => {
					peerCalls++
					await peerResult.promise
					return null
				},
				retryMs: 100000,
			})
			peer.register('rows', definition)
			try {
				if (timing === 'already-sent') {
					peerOnline = true
					peer.changed()
					await until(() => peerCalls === 1, 'peer starts predecessor')
				}
				await net.client.setAuth(
					async () => 'identity-A',
					() => {},
				)
				await tick()
				await net.client.setAuth(
					async () => 'identity-B',
					() => {},
				)
				await tick()
				net.open()
				await tick()
				net.transition(net.adds().at(-1)!.queryId, 'success', [])
				await until(() => canAdmit(boundary), 'replacement identity is confirmed')
				let sent = await raw.outbox!('A', (state) => state.entries[0])
				armed = timing === 'claim-during-refusal'
				online = true
				first.changed()
				if (timing === 'claim-during-refusal') {
					await until(() => gated, 'refusal transaction paused after initial read')
					expect(await raw.outbox!('A', (state) => state.entries[0])).toMatchObject({
						id: oldId,
						delivery: 'queued',
					})
					peerOnline = true
					peer.changed()
					await until(() => peerCalls === 1, 'peer sends while refusal transaction is gated')
					sent = await raw.outbox!('A', (state) => state.entries[0])
				}
				expect(sent).toMatchObject({ id: oldId, delivery: 'sent' })
				expect(sent!.owner).toBeTruthy()
				expect(sent!.leaseUntil).toBeGreaterThan(Date.now())
				refusal.release()
				for (let i = 0; i < 30; i++) await tick()
				const retained = await raw.outbox!('A', (state) =>
					state.entries.find((row) => row.id === oldId),
				)
				expect
					.soft(retained, 'identity refusal retains peer sent record and live lease')
					.toEqual(sent)
				const current = first.enqueue('rows', 'peer-order:write', {}, undefined, request(false))
				void current.catch(() => {})
				await current.stored
				for (let i = 0; i < 30; i++) await tick()
				expect.soft(currentCalls, 'new same-target command cannot overtake unresolved peer').toBe(0)
				peerOnline = false
				peerResult.release()
				await expect
					.poll(() => raw.outbox!('A', (state) => state.entries.some((row) => row.id === oldId)))
					.toBe(false)
				first.changed()
				await until(
					() => currentCalls === 1,
					'durable predecessor removal releases current command',
				)
				currentResult.release()
				await current
				await until(() => oldCode !== undefined, 'old caller settles with typed refusal')
				expect(oldCode).toBe('VIEWER_UNCONFIRMED')
				expect(peerCalls).toBe(1)
			} finally {
				armed = false
				refusal.release()
				peerResult.release()
				currentResult.release()
				await tick()
				await first.close()
				await peer.close()
				stop()
				await net.client.close()
			}
		})

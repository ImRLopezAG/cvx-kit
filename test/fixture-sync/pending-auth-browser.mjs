import React, { useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth, ConvexReactClient, useConvexAuth } from 'convex/react'
import { useLiveQuery } from '@tanstack/react-db'
import { makeFunctionReference } from 'convex/server'
import { KitScope } from '../../src/react/kit-scope'
import { createKit } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const timestamp = (n) => btoa(String.fromCharCode(n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0))
// Real Chromium/IDB/SDK/provider; the protocol peer intentionally answers before auth.
export async function pendingAuthBrowser({ name, tokenA = false, refusal = false }) {
	const adapter = await indexedDbAdapter({ name })
	const key = JSON.stringify([1, 'A', 'collection', 'pending:rows', 'rows', null, '', '{}', true])
	const saved = JSON.stringify([{ _id: 'saved-A' }])
	const marker = 'refusal:["A","pending:rows",{}]'
	await adapter.write('A', key, saved)
	if (refusal) await adapter.mark('A', marker)
	await adapter.outbox('A', (s) =>
		s.entries.push({
			id: 'queued',
			name: 'pending:write',
			args: '{}',
			fingerprint: 'rows\nwrite\npending:write',
			createdAt: 1,
			collectionId: 'rows',
			targets: ['rows'],
			delivery: 'queued',
		}),
	)
	const messages = [],
		preparations = [],
		frames = [],
		errors = [],
		active = new Set()
	let socket,
		querySet = 0,
		identity = 0,
		tick = 0,
		version = { querySet: 0, identity: 0, ts: timestamp(0) },
		handoffs = 0,
		fetches = 0
	const emit = (data) => socket.onmessage?.({ data: JSON.stringify(data) })
	const transition = (value) => {
		const endVersion = { querySet, identity, ts: timestamp(++tick) }
		emit({
			type: 'Transition',
			startVersion: version,
			endVersion,
			modifications: [...active].map((queryId) => ({
				type: 'QueryUpdated',
				queryId,
				value: [{ _id: value }],
				logLines: [],
				journal: null,
			})),
		})
		version = endVersion
	}
	class Socket {
		readyState = 0
		constructor() {
			socket = this
			queueMicrotask(() => {
				this.readyState = 1
				this.onopen?.()
			})
		}
		send(raw) {
			const m = JSON.parse(raw)
			messages.push(m)
			if (m.type === 'ModifyQuerySet') {
				querySet = m.newVersion
				for (const mod of m.modifications) {
					if (mod.type === 'Add') active.add(mod.queryId)
					else active.delete(mod.queryId)
				}
			}
			if (m.type === 'Authenticate') identity = m.baseVersion + 1
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
		}
	}
	const client = new ConvexReactClient('https://pending-auth.convex.cloud', {
		webSocketConstructor: Socket,
		logger: false,
		unsavedChangesWarning: false,
	})
	const mutate = client.mutation.bind(client)
	client.mutation = (...args) => {
		handoffs++
		return mutate(...args)
	}
	const kit = createKit({
		client,
		adapter,
		scope: 'A',
		beforeScope: (_scope, { confirmed }) => {
			preparations.push(confirmed)
		},
	})
	const rows = kit.collection({
		id: 'rows',
		query: makeFunctionReference('pending:rows'),
		mutations: { write: { mutation: makeFunctionReference('pending:write') } },
	})
	void rows.preload()
	async function until(test, label) {
		const deadline = performance.now() + 5000
		while (!test()) {
			if (performance.now() > deadline) throw Error(label)
			await sleep(1)
		}
	}
	await until(() => active.size === 1, 'anonymous query never subscribed')
	// A durable refusal already invalidates its old snapshot during restoration.
	const initialDisk = (await adapter.read('A', key)) ?? null
	const container = document.createElement('div')
	document.body.append(container)
	const root = createRoot(container)
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const fetchAccessToken = async () => {
		fetches++
		if (fetches === 1) await gate
		return tokenA ? `e30.${btoa(JSON.stringify({ iat: 1, exp: 9999999999 }))}.signature` : null
	}
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
	function Screen() {
		const auth = useConvexAuth(),
			local = useLiveQuery((q) => q.from({ row: rows }))
		useLayoutEffect(() => {
			frames.push({
				authenticated: auth.isAuthenticated,
				loading: auth.isLoading,
				ids: (local.data ?? []).map((r) => r._id),
			})
		})
		return React.createElement('main', null, (local.data ?? []).map((r) => r._id).join(','))
	}
	root.render(
		React.createElement(
			ConvexProviderWithAuth,
			{ client, useAuth },
			React.createElement(KitScope, {
				kit,
				scope: 'A',
				identity: 'viewer-A',
				onError: (e) => errors.push(e.message),
			}),
			React.createElement(Screen),
		),
	)
	await until(() => fetches === 1, 'late provider never requested token')
	transition('anonymous')
	await sleep(2000)
	const snapshot = async () => ({
		handoffs,
		wire: messages.filter((m) => m.type === 'Mutation').length,
		preparations: [...preparations],
		disk: (await adapter.read('A', key)) ?? null,
		markers: await adapter.pending('A'),
		outbox: await adapter.outbox('A', (s) => s.entries.map((e) => e.delivery)),
		ids: rows.toArray.map((r) => r._id),
		frames: [...frames],
		fetches,
		errors: [...errors],
	})
	const pending = await snapshot()
	release()
	if (tokenA)
		await until(() => messages.some((m) => m.type === 'Authenticate'), 'token not applied')
	else
		await until(
			() => fetches >= 2 && frames.at(-1)?.loading === false,
			'null auth attempts not finished',
		)
	await sleep(40)
	const applied = await snapshot()
	let confirmed
	if (tokenA) {
		transition('authenticated-A')
		await until(
			() => handoffs === 1 && rows.toArray[0]?._id === 'authenticated-A',
			'confirmed identity failed to publish/drain',
		)
		confirmed = await snapshot()
	}
	root.unmount()
	await sleep(0)
	await kit.close()
	await client.close()
	await adapter.close()
	container.remove()
	return { tokenA, refusal, saved, initialDisk, marker, pending, applied, confirmed }
}

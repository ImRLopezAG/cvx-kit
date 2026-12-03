import {
	assertStorageProtocol,
	storageProtocol,
	storageErased,
	eraseOnProtocolMismatch,
	kitSchemaRead,
	dropKitSchema,
	protocolDDL,
	protocolColumnsRead,
	incarnationRead,
	protocolInit,
	protocolRead,
	protocolSQL,
	legacyOutboxTables,
	legacyOutboxBarrier,
} from './storage-protocol'
import {
	outboxDDL,
	outboxWhere,
	planOutbox,
	emptyOutboxMeta,
	putOutboxRecord,
	outboxRecordParams,
	putOutboxMeta,
	type OutboxRecord,
	type OutboxMeta,
	type OutboxSelection,
} from './outbox-records'
import { ScopeRetiredError } from './opened-scopes'
import type { SyncOutboxState } from './outbox-state'
import { emptySnapshotState, transactionalPersistence, type SnapshotState } from './transactional'
import {
	planScopeTransition,
	type ScopeTransitionResult,
	type SyncPersistence,
} from './persistence'

/** Minimal async SQLite surface; a host adapter may wrap op-sqlite or an already keyed database.
 * The host must bound every statement and transaction call, reject on timeout, and abort or
 * quarantine timed-out work so it cannot commit after a later refusal marker. No core timer
 * can safely cancel an arbitrary host Promise. Expo hosts have the same responsibility. */
export interface SQLiteTransaction {
	execAsync(sql: string): Promise<void>
	runAsync(sql: string, ...params: (string | number | null)[]): Promise<void | { changes: number }>
	getFirstAsync<T>(sql: string, ...params: (string | number | null)[]): Promise<T | null>
}
export interface SQLiteHandle extends SQLiteTransaction {
	withExclusiveTransactionAsync(
		work: (transaction: SQLiteTransaction) => Promise<void>,
	): Promise<void>
}
/** Uses the supplied connection only. The host owns encryption, deadlines and closing. */
export async function eraseSQLiteStorage(database: SQLiteHandle) {
	let result
	await database.withExclusiveTransactionAsync(async (tx) => {
		if ((await readSQLiteProtocol(tx)) === storageProtocol) return
		const schema = await tx.getFirstAsync<{ objects: string }>(kitSchemaRead)
		await tx.execAsync(dropKitSchema(schema!.objects))
		result = storageErased
	})
	return result
}

export function sqliteAdapter(database: SQLiteHandle) {
	return Object.assign(openSQLiteAdapter(database), {
		eraseIncompatibleStorage: () => eraseSQLiteStorage(database),
	})
}

async function openSQLiteAdapter(database: SQLiteHandle): Promise<SyncPersistence> {
	let incarnation: string | undefined
	await database.withExclusiveTransactionAsync(async (tx) => {
		const existed = await tx.getFirstAsync(
			"SELECT 1 FROM sqlite_master WHERE name='cvx_sync_protocol'",
		)
		await tx.execAsync(protocolDDL)
		if (!existed) await tx.execAsync(protocolInit)
		assertStorageProtocol(await readSQLiteProtocol(tx))
		const columns = await tx.getFirstAsync<{ n: number }>(
			"SELECT COUNT(*) AS n FROM pragma_table_info('cvx_sync_protocol') WHERE name='incarnation'",
		)
		if (!columns?.n) await tx.execAsync('ALTER TABLE cvx_sync_protocol ADD COLUMN incarnation TEXT')
		await tx.runAsync(
			'UPDATE cvx_sync_protocol SET incarnation=? WHERE id=1 AND incarnation IS NULL',
			crypto.randomUUID(),
		)
		incarnation = (await tx.getFirstAsync<{ incarnation: string }>(incarnationRead))!.incarnation
		for (const table of legacyOutboxTables) {
			if (
				(
					await tx.getFirstAsync<{ type: string }>(
						'SELECT type FROM sqlite_master WHERE name=?',
						table,
					)
				)?.type === 'table'
			)
				await tx.execAsync(`ALTER TABLE ${table} RENAME TO ${protocolSQL(table)}`)
		}
		for (const sql of outboxDDL) await tx.execAsync(protocolSQL(sql))
		for (const table of legacyOutboxTables) await tx.execAsync(legacyOutboxBarrier(table))
	})
	await database.execAsync(
		'CREATE TABLE IF NOT EXISTS cvx_sync_scopes (scope TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL)',
	)
	await database.execAsync(
		'CREATE TABLE IF NOT EXISTS cvx_sync_opened (deployment TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(deployment,scope))',
	)
	await database.execAsync(
		'CREATE TABLE IF NOT EXISTS cvx_sync_epochs (scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL)',
	)
	const eraseIncompatibleStorage = () => eraseSQLiteStorage(database)
	async function transaction<T>(work: (tx: SQLiteTransaction) => Promise<T>): Promise<T> {
		let result!: T
		await database.withExclusiveTransactionAsync(async (tx) => {
			assertStorageProtocol(await readSQLiteProtocol(tx))
			if (
				(await tx.getFirstAsync<{ incarnation: string }>(incarnationRead))?.incarnation !==
				incarnation
			)
				assertStorageProtocol(undefined)
			result = await work(tx)
		})
		return result
	}
	function makeAdapter(bound?: { scope: string; epoch: number }): SyncPersistence {
		async function assertEpoch(tx: SQLiteTransaction, scope: string) {
			if (
				bound &&
				(scope !== bound.scope ||
					((
						await tx.getFirstAsync<{ epoch: number }>(
							'SELECT epoch FROM cvx_sync_epochs WHERE scope=?',
							scope,
						)
					)?.epoch ?? 0) !== bound.epoch)
			)
				throw new ScopeRetiredError()
		}
		const snapshots = transactionalPersistence({
			async run<T>(scope: string, change: (state: SnapshotState) => T) {
				let result!: T
				await transaction(async (tx) => {
					await assertEpoch(tx, scope)
					const row = await tx.getFirstAsync<{ state: string }>(
						'SELECT state FROM cvx_sync_scopes WHERE scope=?',
						scope,
					)
					// SAFETY: private driver table stores only SnapshotState JSON envelopes.
					const state: SnapshotState = row
						? (JSON.parse(row.state) as SnapshotState)
						: emptySnapshotState()
					const before = JSON.stringify(state)
					result = change(state)
					const after = JSON.stringify(state)
					if (after !== before)
						await tx.runAsync(
							'INSERT INTO cvx_sync_scopes(scope,state) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET state=excluded.state',
							scope,
							after,
						)
				})
				return result
			},
		})
		return {
			...snapshots,
			eraseIncompatibleStorage,
			purge: (scope) =>
				eraseOnProtocolMismatch({ eraseIncompatibleStorage }, () => snapshots.purge(scope)),
			withScopeEpoch: (scope, epoch) => makeAdapter({ scope, epoch }),
			scopeRegistry: {
				async transition(scope, kind, expectedEpoch) {
					const work = async () => {
						let result: ScopeTransitionResult | undefined
						await transaction(async (tx) => {
							const epoch =
								(
									await tx.getFirstAsync<{ epoch: number }>(
										'SELECT epoch FROM cvx_sync_epochs WHERE scope=?',
										scope,
									)
								)?.epoch ?? 0
							if (expectedEpoch !== undefined && epoch !== expectedEpoch) return
							const row = await tx.getFirstAsync<{ state: string }>(
								'SELECT state FROM cvx_sync_scopes WHERE scope=?',
								scope,
							)
							const state: SnapshotState = row ? JSON.parse(row.state) : emptySnapshotState()
							const queue = await tx.getFirstAsync<{ state: string }>(
								protocolSQL('SELECT state FROM cvx_sync_queue_meta WHERE scope=?'),
								scope,
							)
							const meta: OutboxMeta = queue ? JSON.parse(queue.state) : emptyOutboxMeta()
							const plan = planScopeTransition(
								epoch,
								kind,
								state.markers.some((m) => m.key === null),
								meta,
							)
							if (plan.purge) {
								state.rows = []
								state.markers = state.markers.filter((m) => m.key !== null)
								if (kind === 'retire')
									state.markers.push({ key: null, generation: crypto.randomUUID() })
								await tx.runAsync(
									'INSERT INTO cvx_sync_scopes(scope,state) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET state=excluded.state',
									scope,
									JSON.stringify(state),
								)
								await tx.runAsync(protocolSQL('DELETE FROM cvx_sync_writes WHERE scope=?'), scope)
								await tx.runAsync(protocolSQL(putOutboxMeta), scope, JSON.stringify(meta))
							}
							await tx.runAsync(
								'INSERT INTO cvx_sync_epochs(scope,epoch) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET epoch=excluded.epoch',
								scope,
								plan.epoch,
							)
							result = { epoch: plan.epoch, retirementEpoch: plan.retirementEpoch }
						})
						return result
					}
					const result =
						kind === 'retire'
							? await eraseOnProtocolMismatch({ eraseIncompatibleStorage }, work)
							: await work()
					return result && 'storageErased' in result ? { epoch: 0, ...result } : result
				},
				async epoch(scope) {
					return transaction(
						async (tx) =>
							(
								await tx.getFirstAsync<{ epoch: number }>(
									'SELECT epoch FROM cvx_sync_epochs WHERE scope=?',
									scope,
								)
							)?.epoch ?? 0,
					)
				},
				async advanceEpoch(scope) {
					let epoch = 0
					await transaction(async (tx) => {
						await tx.runAsync(
							'INSERT INTO cvx_sync_epochs(scope,epoch) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1',
							scope,
						)
						epoch = (await tx.getFirstAsync<{ epoch: number }>(
							'SELECT epoch FROM cvx_sync_epochs WHERE scope=?',
							scope,
						))!.epoch
					})
					return epoch
				},
				async register(deployment, scope) {
					await transaction(async (tx) => {
						await tx.runAsync(
							'INSERT OR IGNORE INTO cvx_sync_opened(deployment,scope) VALUES(?,?)',
							deployment,
							scope,
						)
					})
				},
				async list(deployment) {
					return transaction(async (tx) => {
						const row = await tx.getFirstAsync<{ scopes: string }>(
							'SELECT json_group_array(scope) AS scopes FROM cvx_sync_opened WHERE deployment=?',
							deployment,
						)
						// SAFETY: the registry contains only TEXT scope IDs.
						return JSON.parse(row?.scopes ?? '[]') as string[]
					})
				},
			},
			async outbox<T>(
				scope: string,
				change: (state: SyncOutboxState) => T,
				select?: OutboxSelection,
			): Promise<T> {
				let result!: T
				await transaction(async (tx) => {
					await assertEpoch(tx, scope)
					const row = await tx.getFirstAsync<{ state: string }>(
						protocolSQL('SELECT state FROM cvx_sync_queue_meta WHERE scope=?'),
						scope,
					)
					const meta: OutboxMeta = row ? JSON.parse(row.state) : emptyOutboxMeta()
					const where = outboxWhere(select)
					const rows = await tx.getFirstAsync<{ records: string }>(
						protocolSQL(
							'SELECT json_group_array(json(record)) AS records FROM (SELECT record FROM cvx_sync_writes WHERE scope=?',
						) +
							protocolSQL(where.sql) +
							' ORDER BY sequence)',
						scope,
						...(select?.head ? [scope] : []),
						...where.params,
					)
					// SAFETY: the private JSON aggregation contains only stored OutboxRecord envelopes.
					const records = JSON.parse(rows?.records ?? '[]') as OutboxRecord[]
					const plan = planOutbox(meta, records, change)
					for (const id of plan.removed)
						await tx.runAsync(
							protocolSQL('DELETE FROM cvx_sync_writes WHERE scope=? AND id=?'),
							scope,
							id,
						)
					for (const record of plan.writes)
						await tx.runAsync(protocolSQL(putOutboxRecord), ...outboxRecordParams(scope, record))
					await tx.runAsync(protocolSQL(putOutboxMeta), scope, JSON.stringify(plan.meta))
					result = plan.result
				})
				return result
			},
		}
	}
	return makeAdapter()
}

async function readSQLiteProtocol(tx: SQLiteTransaction) {
	return (await tx.getFirstAsync(protocolColumnsRead))
		? (await tx.getFirstAsync<{ version: number }>(protocolRead))?.version
		: undefined
}

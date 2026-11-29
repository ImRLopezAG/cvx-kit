// Characterises the native wire forms of the query engine's bottom layer (U23): the validators
// Convex receives for `paginationOpts(...)` and `paginated(dto)` args and page results, the shared
// filter contract schema, and the sealed cursor tokens. The snapshot is frozen v1 (Zod) output (see
// README.md). Validator parity stays fixed; rc.5 rejects the former cursor format.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { queryGeneric } from 'convex/server'
import { v } from 'convex/values'
import { describe, expect, test } from 'vite-plus/test'
import { k, type KType } from '../../src/k'
import { defineFilterContract } from '../../src/filters'
import {
	createCursorCodec,
	createScopedCursorCodec,
	CursorError,
	type CursorBinding,
} from '../../src/querying/cursors'
import { kCustomQuery, type KArgs } from '../../src/registration'
import { kTable, paginated } from '../../src/table'
import { toSnapshot, validatorJson, type Snapshot } from './helpers'
const SNAPSHOT_FILE = new URL('./v1-pagination.snapshot.json', import.meta.url)
type Registered = {
	isConvexFunction: true
}
/** What Convex reads from a registered function, as the snapshot records it. */
type Exported = {
	args: Snapshot
	returns: Snapshot
}
function exported(fn: Registered): Exported {
	// SAFETY: native builders attach exportArgs/exportReturns at runtime; the public declaration strips them.
	const raw = fn as Registered & {
		exportArgs(): string
		exportReturns(): string
	}
	return {
		args: digest(JSON.parse(raw.exportArgs())),
		returns: digest(JSON.parse(raw.exportReturns())),
	}
}
/**
 * Full filter validators run to megabytes (the reason the compact boundary exists), so the snapshot
 * keeps the size and SHA-256 of their key-sorted JSON; small values are kept as they are.
 */
export function digest(value: Snapshot): Snapshot {
	const text = JSON.stringify(toSnapshot(value))
	if (text.length <= 4096) return toSnapshot(value)
	return { bytes: text.length, sha256: createHash('sha256').update(text).digest('hex') }
}
const contractFields = {
	status: v.union(v.literal('open'), v.literal('done')),
	title: v.string(),
	score: v.number(),
	count: v.optional(v.int64()),
	active: v.boolean(),
	nullable: v.union(v.string(), v.null()),
	reference: v.id('targets'),
}
export const taskSelection = {
	status: true,
	title: true,
	score: true,
	count: true,
	active: true,
	note: true,
	owner: true,
	_id: true,
	_creationTime: true,
	createdAt: true,
} as const
export const memberSelection = { member: true, tag: true, archivedAt: true } as const
const key = () => new Uint8Array(64).fill(31)
export const cursorConfig = () => ({
	version: '1',
	currentKeyId: 'current',
	keys: { current: key() },
})
export const cursorBinding = (): CursorBinding => ({
	table: 'tasks',
	index: 'by_status',
	order: 'asc',
	clientFilters: { status: 'open' },
	serverFilters: { archived: false },
	relationPath: ['projects', 'tasks'],
	parent: 'parent-id',
	principal: 'user-id',
	tenant: 'tenant-id',
	policyVersion: '1',
	engineVersion: '1',
	registryVersion: '1',
})
export const cursorScope = {
	mode: 'authenticated',
	principal: 'user-id',
	organization: 'org',
	tenant: 'tenant-id',
	role: 'member',
	policyVersion: '1',
} as const
export const scopedOptions = { domain: 'native-v1', bind: { filters: { status: 'open' } } }
export const scopedPayload = { native: 'private-native-position', seen: 9n }
/** The observations from the v2 `k` layer: kTable, kCustomQuery and the `k` contract and codec. */
async function v2Observations(): Promise<Snapshot> {
	const tasks = kTable('tasks', {
		status: k.enum(['open', 'done']),
		title: k.string(),
		score: k.number(),
		count: k.int64().optional(),
		active: k.boolean(),
		note: k.string().nullable(),
		owner: k.id('users'),
	})
	const members = kTable('members', {
		member: k.union([k.id('users'), k.string()]),
		tag: k.union([k.literal('a'), k.literal(1)]),
	})
	const register = (args: KArgs, returns?: KType) =>
		exported(kQuery()({ args, returns, handler: () => null }))
	const taskOpts = tasks.paginationOpts(taskSelection)
	const memberOpts = members.paginationOpts(memberSelection)
	const compactOpts = tasks.paginationOpts(taskSelection, { validator: 'compact' })
	const page = paginated(tasks.publicDto.extend({ title: k.string() }))
	const contract = defineFilterContract(contractFields)
	const transport = createCursorCodec(cursorConfig())
	const scoped = createScopedCursorCodec(transport.custom, cursorScope, {
		...scopedOptions,
		schema: k.object({ native: k.string().nullable(), seen: k.int64() }),
	})
	return toSnapshot({
		paginationOpts: {
			tasks: {
				validator: digest(validatorJson(taskOpts.validator)),
				registered: register(taskOpts),
			},
			members: {
				validator: digest(validatorJson(memberOpts.validator)),
				registered: register(memberOpts),
			},
			tasksCompact: {
				validator: digest(validatorJson(compactOpts.validator)),
				registered: register(compactOpts),
			},
			nested: register({ paginationOpts: taskOpts }),
		},
		paginated: {
			args: register(page.args),
			result: register({}, page.result).returns,
		},
		contract: {
			schema: digest(validatorJson(contract.schema.validator)),
			native: contract.native,
			describe: contract.describe(),
			registered: register({ filters: contract.schema.optional() }),
		},
		cursors: {
			pc: await transport.seal('opaque helper continuation', cursorBinding()),
			cc: await transport.custom.seal('opaque custom', cursorBinding()),
			scoped: await scoped.seal(scopedPayload),
		},
	})
}
function kQuery() {
	return kCustomQuery(queryGeneric, NoOp)
}
export function readPaginationSnapshot(): Snapshot {
	return JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8'))
}
describe('v2 pagination, filter and cursor wire forms', () => {
	test('preserve v1 validators while issuing new-format cursors', async () => {
		// SAFETY: these observations are the dictionary returned above.
		const { cursors, ...current } = (await v2Observations()) as Record<string, Snapshot>
		// SAFETY: the frozen snapshot is a top-level dictionary.
		const { cursors: previous, ...baseline } = readPaginationSnapshot() as Record<string, Snapshot>
		expect(current).toEqual(baseline)
		expect(cursors).not.toEqual(previous)
	})
	test('reject v1 tokens and open new tokens while rejecting tampering', async () => {
		const recorded = await v2Observations()
		// SAFETY: the frozen snapshot records these tokens as strings.
		const tokens = (
			recorded as {
				cursors: {
					pc: string
					cc: string
					scoped: string
				}
			}
		).cursors
		const transport = createCursorCodec(cursorConfig())
		// SAFETY: the frozen snapshot stores each historical cursor as a string.
		const old = readPaginationSnapshot() as { cursors: { pc: string; cc: string; scoped: string } }
		await expect(transport.open(old.cursors.pc, cursorBinding())).rejects.toThrow(CursorError)
		await expect(transport.custom.open(old.cursors.cc, cursorBinding())).rejects.toThrow(
			CursorError,
		)
		expect(await transport.open(tokens.pc, cursorBinding())).toBe('opaque helper continuation')
		expect(await transport.custom.open(tokens.cc, cursorBinding())).toBe('opaque custom')
		const scoped = createScopedCursorCodec(transport.custom, cursorScope, {
			...scopedOptions,
			schema: k.object({ native: k.string().nullable(), seen: k.int64() }),
		})
		expect(await scoped.open(tokens.scoped)).toEqual(scopedPayload)
		const flip = (token: string) => token.slice(0, -2) + (token.endsWith('00') ? '01' : '00')
		await expect(
			async () => await transport.open(flip(tokens.pc), cursorBinding()),
		).rejects.toThrow(CursorError)
		await expect(
			async () => await transport.custom.open(flip(tokens.cc), cursorBinding()),
		).rejects.toThrow(CursorError)
		await expect(async () => await scoped.open(flip(tokens.scoped))).rejects.toThrow(CursorError)
		await expect(async () => await transport.open(tokens.cc, cursorBinding())).rejects.toThrow(
			CursorError,
		)
		await expect(
			async () =>
				await transport.open(tokens.pc, { ...cursorBinding(), clientFilters: { status: 'done' } }),
		).rejects.toThrow(CursorError)
		const strict = createScopedCursorCodec(transport.custom, cursorScope, {
			...scopedOptions,
			schema: k.object({ native: k.string() }),
		})
		await expect(async () => await strict.open(tokens.scoped)).rejects.toThrow(CursorError)
	})
})

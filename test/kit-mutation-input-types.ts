import type { FunctionReference } from 'convex/server'
import type { GenericId } from 'convex/values'
import type { Id } from './fixture-compact-pagination/convex/_generated/dataModel'
import type { k } from '../src/k'
import type { KitCollection } from '../src/sync/collection'

type UserId = Id<'users'>
type ContactId = k.infer<ReturnType<typeof k.id<'contacts'>>>
type Row = { _id: UserId; contact?: ContactId; title: string }
type Args = {
	id: UserId
	contact?: ContactId
	rows: Row[][]
	choice: { kind: 'user'; id: UserId } | { kind: 'contact'; id: ContactId }
	maybe: UserId | null
	bytes: ArrayBuffer
	view: Uint8Array
	date: Date
	callback: (id: UserId) => ContactId
}
type Ref = FunctionReference<'mutation', 'public', Args, UserId>
declare const collection: KitCollection<Row, { save: Ref }>
type Input = Parameters<typeof collection.mutations.save>[0]
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T

const checks: [
	Assert<Equal<Input['id'], UserId>>,
	Assert<Equal<Input['contact'], ContactId | undefined>>,
	Assert<Equal<Input['rows'][number][number]['_id'], GenericId<'users'>>>,
	Assert<Equal<Input['maybe'], UserId | null>>,
	Assert<Equal<Input['bytes'], ArrayBuffer>>,
	Assert<Equal<Input['view'], Uint8Array>>,
	Assert<Equal<Input['date'], Date>>,
	Assert<Equal<Input['callback'], Args['callback']>>,
] = [true, true, true, true, true, true, true, true]
void checks

export function checkMutationInput(args: Args, userId: UserId, contactId: ContactId) {
	collection.mutations.save(args)
	collection.mutations.save({
		...args,
		$origin: 'row',
		contact: undefined,
		rows: [[{ _id: userId, contact: contactId, title: 'row', $synced: true }]],
		choice: { kind: 'contact', id: contactId, $origin: 'row' },
	})
	collection.mutations.save({ ...args, choice: { kind: 'user', id: userId } })
	// @ts-expect-error IDs retain their table brand.
	collection.mutations.save({ ...args, id: contactId })
	// @ts-expect-error Unbranded strings cannot replace generated IDs.
	collection.mutations.save({ ...args, id: 'user' })
	// @ts-expect-error Unions retain the relationship between discriminator and ID table.
	collection.mutations.save({ ...args, choice: { kind: 'contact', id: userId } })
	// @ts-expect-error Only reserved metadata keys are added to plain objects.
	collection.mutations.save({ ...args, unknown: true })
	// @ts-expect-error Nested rows still require their fields.
	collection.mutations.save({ ...args, rows: [[{ _id: userId, $origin: 'row' }]] })
}

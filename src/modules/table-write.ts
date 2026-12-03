import type { Value } from 'convex/values'

type Fields = { readonly [name: string]: Value | undefined }
/** Shared CRUD storage boundary: explicit server stamps override input, omitted fields stay omitted. */
// oxlint-disable-next-line anti-slop/no-known-value-widening -- Heterogeneous table storage fields cross this shared CRUD dispatch boundary.
export function tableWriteValues(input: Fields, stamps: Fields): Record<string, Value> {
	const values: Record<string, Value> = {}
	for (const [name, value] of Object.entries({ ...input, ...stamps }))
		if (value !== undefined) values[name] = value
	// oxlint-disable-next-line anti-slop/no-known-value-widening -- Storage dispatch returns an open set of registry-validated native fields.
	return values
}

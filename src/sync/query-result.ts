import { SyncError } from './errors'
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Native query results cross this validation boundary. */
/** Ordinary query results share validation across the shell and hydrated engine. */
export function queryRows(value: unknown): object[] {
	const rows = Array.isArray(value) ? value : value === null ? [] : [value]
	if (!rows.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row)))
		throw new SyncError('kitCollection query must return objects, an object, null or a native page')
	return rows
}

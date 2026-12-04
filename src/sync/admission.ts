import type { DefaultFunctionArgs } from 'convex/server'
import type { KitClient } from './collection'
import {
	admissionFacts,
	canAdmit,
	freshAdmission,
	clientBoundary,
	LocalClientError,
} from './client'
import type { DeliveryReply } from './receipt'

export type AdmissionRequest = {
	readonly scope: string
	readonly generation: number
	readonly identity: Readonly<{ applied: number; version: number }> | undefined
	readonly displayPermitted: boolean
	readonly client: KitClient
	readonly current: () => boolean
}
export const forwardedAdmissions = new WeakMap<
	Function,
	(
		input: DefaultFunctionArgs,
		request: AdmissionRequest,
		clientKey?: string,
	) => DeliveryReply<unknown>
>()
export const scopeUnavailable = () =>
	new LocalClientError('The kit is closed or switching scope', 'KIT_SCOPE_UNAVAILABLE')
/** Capture once at the public call boundary; forwarding must retain this request. */
export function captureAdmission(input: {
	client: KitClient
	scope: string | null
	generation: number
	current(): boolean
	displayPermitted: boolean
	initial: boolean
	auth?: boolean
}): AdmissionRequest {
	if (!input.current()) throw scopeUnavailable()
	if (input.scope === null) throw unconfirmed()
	const client = clientBoundary(input.client, input.auth)
	const identity = admissionFacts(client)
	if (
		!canAdmit(client) &&
		!(input.initial && freshAdmission(input.client) && (!identity || identity.applied <= 1))
	)
		throw unconfirmed()
	return { ...input, client, scope: input.scope, identity }
}

/** Authority for in-memory requests, up to their atomic durable admission. */
export function checkAdmission(
	request: AdmissionRequest,
	step: 'prediction' | 'commit',
	displayPermitted = true,
	activated = false,
): boolean {
	if (!activated && !request.current()) throw scopeUnavailable()
	const now = admissionFacts(request.client)
	if (request.identity) {
		// A command issued before any token may adopt only the first applied identity.
		const expected =
			request.identity.applied === 0
				? now && now.applied <= 1
				: now?.applied === request.identity.applied
		if (!expected) throw unconfirmed()
	}
	return step !== 'prediction' || ((activated || request.displayPermitted) && displayPermitted)
}

function unconfirmed() {
	return new LocalClientError(
		'The viewer is not confirmed; mutations require a confirmed scope',
		'VIEWER_UNCONFIRMED',
	)
}

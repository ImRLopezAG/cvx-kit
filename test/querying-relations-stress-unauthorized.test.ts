import { relationshipStressTest } from './fixture-querying/relationships-stress-run'

relationshipStressTest({
	label: 'no authorized related target',
	cases: ['no_authorized_related_target'],
})

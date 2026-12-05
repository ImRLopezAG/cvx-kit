import { relationshipStressTest } from './fixture-querying/relationships-stress-run'

relationshipStressTest({
	label: 'plain filters and child continuations',
	cases: [
		'department_status_active',
		'range_and_not',
		'or_common_department',
		'or_no_common_binding',
	],
	childContinuations: true,
})

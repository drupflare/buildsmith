import { BudgetMeter } from '../core/budget';
import { canonicalDigest, sealPlan } from '../core/canonical';
import { BuildsmithError } from '../core/errors';
import type {
	EditRequest,
	PackageRequest,
	Plan,
	PlanOptions,
	Request,
	RuntimeCapability,
	Target,
	Task
} from '../core/types';
import { CMS } from './cms';
import { planExport } from './cms/drupal';
import { ANY_TARGET, planSource, task, type EngineHost } from './context';

type EditFields = Pick<EditRequest, 'branch' | 'author'>;

/** Creates a sealed plan for a request. Network reads happen here only to pin mutable references. */
export async function plan(
	request: Request,
	options: PlanOptions & { host: EngineHost }
): Promise<Plan> {
	const { host, policy, signal } = options;
	const meter = new BudgetMeter(policy.budget);
	const pins: Record<string, string> = {};
	const requires: RuntimeCapability[] = [];
	let tasks: Task[] = [];
	let target: Target = ANY_TARGET;
	let sealed = policy;

	switch (request.kind) {
		case 'source':
			target = request.target;
			tasks = await planSource(request.source, { host, meter, pins, policy, signal });
			break;
		case 'package':
			target = request.target;
			tasks = planPackage(request);
			break;
		case 'provision': {
			target = request.target;
			const cms = CMS[request.cms.name];
			if (!cms) {
				throw new BuildsmithError(
					'UnsupportedFeature',
					`no installer for ${request.cms.name}`,
					{
						stage: 'plan',
						remedy: 'use drupal, wordpress or joomla'
					}
				);
			}
			const planned = await cms.plan(request, { host, meter, pins, policy, signal });
			tasks = planned.tasks;
			sealed = planned.policy ?? policy;
			requires.push({ language: 'php', operations: planned.operations });
			break;
		}
		case 'edit':
			tasks = [planEdit(request, pins)];
			break;
		case 'export':
			tasks = [planExport(request)];
			break;
	}

	const estimate = {
		bytes: 0,
		requests: tasks.reduce((sum, t) => sum + t.estimate.requests, 0),
		tasks: tasks.length
	};
	return sealPlan({ request, target, policy: sealed, pins, tasks, requires, estimate });
}

function planPackage(request: PackageRequest): Task[] {
	if (
		request.ecosystem !== 'composer' &&
		request.ecosystem !== 'npm' &&
		request.ecosystem !== 'bun'
	) {
		return [];
	}
	if (request.ecosystem === 'composer' && (request.tree !== undefined || request.dev)) {
		throw new BuildsmithError('UnsupportedFeature', 'composer takes no tree or dev yet', {
			stage: 'plan',
			remedy: 'install composer into an empty tree, or use an npm or bun lock'
		});
	}
	const inputs = [
		request.manifest.digest,
		...(request.lock ? [request.lock.digest] : []),
		...(request.tree ? [request.tree] : [])
	];
	const lockKey = request.lock?.digest ?? '';
	const extra = [...(request.tree ? [request.tree] : []), ...(request.dev ? ['dev'] : [])];
	return [
		task(
			'package.install',
			'layout',
			request.ecosystem === 'composer' ? 'composer-install' : `${request.ecosystem}-install`,
			{
				inputs,
				outputs: ['tree'],
				key: [request.ecosystem, request.manifest.digest, lockKey, ...extra].join(':')
			}
		)
	];
}

function planEdit(request: EditRequest, pins: Record<string, string>): Task {
	const fields = editFields(request);
	for (const edit of request.edits) {
		if ('expectedBlob' in edit && edit.expectedBlob !== undefined) {
			throw unsupportedBlob('path' in edit ? edit.path : edit.from);
		}
	}
	pins['edit.base'] = request.base.commit;
	return task('edit.commit', 'publish', 'git-commit', {
		inputs: [request.base.remote, request.base.commit],
		outputs: ['commit'],
		key: canonicalDigest({
			base: request.base,
			branch: fields.branch,
			edits: request.edits,
			message: request.message ?? null
		})
	});
}

/** Reads the edit fields a request must carry. Throws `Unsatisfiable` when one is missing. */
export function editFields(request: EditRequest): EditFields {
	// a request can arrive as parsed JSON, so the types are not proof
	const { branch, author } = request as Partial<EditFields>;
	if (typeof branch !== 'string' || branch === '') {
		throw new BuildsmithError('Unsatisfiable', 'an edit request needs a branch', {
			stage: 'plan',
			remedy: 'set branch to the branch the commit goes on'
		});
	}
	if (!author || typeof author.name !== 'string' || typeof author.email !== 'string') {
		throw new BuildsmithError(
			'Unsatisfiable',
			'an edit request needs an author name and email',
			{
				stage: 'plan',
				remedy: 'set author to { name, email }'
			}
		);
	}
	return { branch, author: { name: author.name, email: author.email } };
}

function unsupportedBlob(path: string): BuildsmithError {
	return new BuildsmithError('UnsupportedFeature', `expectedBlob on ${path} is not checked yet`, {
		stage: 'plan',
		remedy: 'remove expectedBlob; the commit checks the branch head only'
	});
}

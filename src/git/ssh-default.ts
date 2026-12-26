import { BuildsmithError } from '../core/errors';

// edgeport needs cloudflare:sockets, so only the workerd condition of #ssh reaches it
export const connect: (typeof import('edgeport/ssh'))['connect'] = () => {
	throw new BuildsmithError('UnsupportedFeature', 'SSH needs a connector on this runtime', {
		stage: 'fetch',
		remedy: 'pass connect to connectGitSsh'
	});
};

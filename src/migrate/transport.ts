import { migrateError } from './errors';
import { destination, type SshTarget } from './target';

/** What a remote command produced. A non-zero `code` is data, not an exception. */
export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * How a source host is reached.
 *
 * Everything the migration does to a server goes through this, so a survey can be driven from a
 * recorded transcript, a fixture or a live connection without the caller knowing which. A host
 * implements it over its own SSH; nothing above it constructs an `ssh` command line.
 */
export interface Transport {
	/** a human label for the connection, used in reports */
	readonly label: string;
	exec(command: string): Promise<CommandResult & { unknown?: UnknownOutcome }>;
	/** runs a command with its stdout written to `out` as bytes; a dump or a tar */
	download(command: string, out: string): Promise<Capture>;
}

/**
 * What a run is left with after ssh exited 255 and the command was sent again.
 *
 * ssh returns 255 for a refused connection and also after a command has started, and a remote
 * command can exit 255 itself, so the first attempt may have run to the end. `firstSha256` is what
 * the first attempt left behind (null when it left nothing); `agreed` says whether the accepted
 * capture matches it byte for byte, which is the only evidence the first one was whole.
 */
export interface UnknownOutcome {
	attempts: number;
	firstSha256: string | null;
	agreed: boolean | null;
}

export interface Capture {
	code: number;
	stderr: string;
	bytes: number;
	/** the accepted capture's checksum; set only when an earlier attempt's outcome was unknown */
	sha256?: string;
	unknown?: UnknownOutcome;
}

/**
 * Builds the `ssh` argv for one remote command.
 *
 * `BatchMode=yes` keeps ssh from waiting on a password prompt nobody can answer. The remote command
 * is the last argument and is never concatenated into a shell string here.
 */
export function sshArgs(target: SshTarget, command: string): string[] {
	const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new'];
	if (target.port !== null) args.push('-p', String(target.port));
	if (target.identity) args.push('-i', target.identity);
	// after `--`, ssh reads nothing as an option, whatever the user name starts with
	args.push('--', destination(target), command);
	return args;
}

/** how many times a transport sends a command again after ssh exits 255 */
export const SSH_ATTEMPTS = 3;

/** A command and its recorded result. */
export type Transcript = Record<string, CommandResult>;

/** A transport backed by a recorded transcript. */
export function replayTransport(transcript: Transcript, label = 'replay'): Transport {
	return {
		label,
		async exec(command) {
			const hit = transcript[command];
			if (hit === undefined) {
				throw migrateError('transport', `the transcript has no entry for: ${command}`);
			}
			return hit;
		},
		async download(command) {
			throw migrateError('transport', `a transcript cannot replay a byte stream: ${command}`);
		}
	};
}

/** A transport that refuses every command, so a dry run cannot leak a connection. */
export function refusingTransport(label = 'dry-run'): Transport {
	const refuse = (command: string) =>
		migrateError('transport', `dry run: refused to execute \`${command}\``);
	return {
		label,
		async exec(command) {
			throw refuse(command);
		},
		async download(command) {
			throw refuse(command);
		}
	};
}

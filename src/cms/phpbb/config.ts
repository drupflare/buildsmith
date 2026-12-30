/** The board identity the installer writes into the new configuration. */
export interface PhpbbSite {
	name: string;
	description: string;
	lang?: string;
	adminName: string;
	adminEmail: string;
}

/** The MySQL or MariaDB database the installer creates its tables in. */
export interface PhpbbDatabase {
	host: string;
	port?: number;
	name: string;
	user: string;
	prefix: string;
}

/** The two passwords the installer needs; they live only in the job's input. */
export interface PhpbbSecrets {
	adminPassword: string;
	dbPassword: string;
}

/**
 * The registry key of the MySQL driver in phpBB's installer (`supported_dbms` in
 * `phpbb/install/helper/database.php`). The installer maps it to the driver class itself.
 */
export const PHPBB_DBMS = 'mysqli';

/**
 * The YAML file phpBB's CLI installer reads (`install/phpbbcli.php install <file>`). Every scalar
 * is a JSON string, which is also a valid YAML double-quoted scalar, so a password with quotes or
 * a backslash survives the trip.
 */
export function phpbbInstallConfig(
	site: PhpbbSite,
	database: PhpbbDatabase,
	secrets: PhpbbSecrets
): string {
	const config = {
		installer: {
			admin: {
				name: site.adminName,
				password: secrets.adminPassword,
				email: site.adminEmail
			},
			// phpbb refuses an empty description and fills an omitted one with its own tagline
			board: {
				lang: site.lang ?? 'en',
				name: site.name,
				description: site.description || ' '
			},
			database: {
				dbms: PHPBB_DBMS,
				dbhost: database.host,
				dbport: String(database.port ?? 3306),
				dbuser: database.user,
				dbpasswd: secrets.dbPassword,
				dbname: database.name,
				table_prefix: database.prefix
			},
			server: {
				cookie_secure: true,
				server_protocol: 'https://',
				force_server_vars: false,
				server_name: 'localhost',
				server_port: 443,
				script_path: '/'
			}
		}
	};
	return `${yamlLines(config, 0).join('\n')}\n`;
}

function yamlLines(node: Record<string, unknown>, depth: number): string[] {
	const pad = '  '.repeat(depth);
	return Object.entries(node).flatMap(([key, value]) =>
		typeof value === 'object' && value !== null
			? [`${pad}${key}:`, ...yamlLines(value as Record<string, unknown>, depth + 1)]
			: [`${pad}${key}: ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`]
	);
}

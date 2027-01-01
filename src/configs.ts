import { Regex, type CompanionStaticConfigFields, type DropdownChoice } from '@companion-module/base'
import { generateEngineId } from './oidUtils.js'
import type { ModuleTypes } from './types.js'
import * as os from 'os'

export type ModuleConfig = {
	ip: string
	port: number
	trapPort: number
	version: 'v1' | 'v2c' | 'v3'
	community: string
	walk: string
	engineID: string
	username: string
	securityLevel: 'noAuthNoPriv' | 'authNoPriv' | 'authPriv'
	authProtocol: 'md5' | 'sha' | 'sha224' | 'sha256' | 'sha384' | 'sha512'
	privProtocol: 'aes' | 'aes256b' | 'aes256r' | 'des'
	traps: boolean
	portBind: number
	interval: number
	variables: boolean
	verbose: boolean
}

export type ModuleSecrets = {
	authKey: string
	privKey: string
}

// The config fields are read once, when the connection's process starts, so only facts about the process can shape
// them. Companion starts the process with --openssl-legacy-provider when the connection has the insecure-algorithms
// permission.
const hasLegacyProviders = process.execArgv.includes('--openssl-legacy-provider')
const isLinuxUser = os.platform() === 'linux' && os.userInfo().username !== 'root'

/**
 * The Priv Protocol choices. DES is offered only when the process runs with --openssl-legacy-provider, or when it is
 * already selected, so that a saved DES config still shows its value, marked unavailable.
 */
export function getPrivProtocolChoices(isDesSelected: boolean): DropdownChoice<ModuleConfig['privProtocol']>[] {
	const privProtocols: DropdownChoice<ModuleConfig['privProtocol']>[] = [
		{ id: 'aes', label: '128-bit AES encryption (CFB-AES-128)' },
		{ id: 'aes256b', label: '256-bit AES encryption (CFB-AES-256) with "Blumenthal" key localization' },
		{ id: 'aes256r', label: '256-bit AES encryption (CFB-AES-256) with "Reeder" key localization' },
	]

	if (hasLegacyProviders) privProtocols.push({ id: 'des', label: 'DES encryption (CBC-DES)' })
	else if (isDesSelected) privProtocols.push({ id: 'des', label: 'DES encryption (CBC-DES) [UNAVAILABLE]' })

	return privProtocols
}

export const ConfigFields: CompanionStaticConfigFields<ModuleTypes> = [
	{
		type: 'textinput',
		id: 'ip',
		label: 'Agent Address',
		width: 6,
		regex: Regex.IPV4,
		default: '127.0.0.1',
		minLength: 7,
	},
	{
		type: 'number',
		id: 'port',
		label: 'UDP Port',
		width: 6,
		min: 1,
		max: 65535,
		default: 161,
		description: 'Connection will make Get and Set requests to this port',
	},
	{
		type: 'number',
		id: 'trapPort',
		label: 'Trap Port',
		width: 6,
		min: 1,
		max: 65535,
		default: 162,
		description: 'Connection will send traps and informs to this port',
	},
	{
		type: 'dropdown',
		id: 'version',
		label: 'SNMP Version',
		width: 6,
		choices: [
			{ id: 'v1', label: 'SNMP v1' },
			{ id: 'v2c', label: 'SNMP v2c' },
			{ id: 'v3', label: 'SNMP v3' },
		],
		default: 'v1',
	},
	{
		type: 'textinput',
		id: 'community',
		width: 6,
		label: 'Community',
		default: 'companion',
		isVisibleExpression: ` $(options:version) === 'v1' || $(options:version) === 'v2c'`,
		regex: '/^[\\x20-\\x7E]{0,255}$/',
	},
	{
		type: 'textinput',
		id: 'walk',
		width: 6,
		label: 'Walk OIDs',
		default: '',
		description: 'Comma separated list of OIDs to walk on init.',
		regex: '/^$|^(0|1|2)(\\.(0|[1-9]\\d*))+(?:,\\s*(0|1|2)(\\.(0|[1-9]\\d*))+)*$/',
		minLength: 0,
		multiline: true,
	},
	{
		type: 'static-text',
		id: 'infov3',
		width: 12,
		label: '',
		value: '<h6>SNMP v3 Configuration</h6>',
		isVisibleExpression: ` $(options:version) === 'v3'`,
	},
	{
		type: 'textinput',
		id: 'engineID',
		width: 6,
		label: 'Engine ID',
		default: generateEngineId(63849),
		isVisibleExpression: ` $(options:version) === 'v3'`,
		regex: '/^[0-9a-fA-F]{10,64}$/',
	},
	{
		type: 'textinput',
		id: 'username',
		width: 6,
		label: 'User Name',
		default: 'companion',
		isVisibleExpression: ` $(options:version) === 'v3'`,
		minLength: 1,
		regex: '/^[a-zA-Z0-9_\\-\\.]{1,32}$/',
	},
	{
		type: 'dropdown',
		id: 'securityLevel',
		label: 'Security Level',
		width: 12,
		choices: [
			{ id: 'noAuthNoPriv', label: 'noAuthNoPriv - No message authentication or encryption' },
			{ id: 'authNoPriv', label: 'authNoPriv - Message authentication and no encryption' },
			{ id: 'authPriv', label: 'authPriv - Message authentication and encryption' },
		],
		default: 'noAuthNoPriv',
		isVisibleExpression: ` $(options:version) === 'v3'`,
	},
	{
		type: 'dropdown',
		id: 'authProtocol',
		label: 'Auth Protocol',
		width: 6,
		choices: [
			{ id: 'md5', label: 'MD5 message authentication (HMAC-MD5)' },
			{ id: 'sha', label: 'SHA-1 message authentication (HMAC-SHA-1)' },
			{ id: 'sha224', label: 'SHA-224 message authentication (HMAC-SHA-224)' },
			{ id: 'sha256', label: 'SHA-256 message authentication (HMAC-SHA-256)' },
			{ id: 'sha384', label: 'SHA-384 message authentication (HMAC-SHA-384)' },
			{ id: 'sha512', label: 'SHA-512 message authentication (HMAC-SHA-512)' },
		],
		default: 'md5',
		isVisibleExpression: ` $(options:version) === 'v3' && ( $(options:securityLevel) === 'authNoPriv' || $(options:securityLevel) === 'authPriv' )`,
	},
	{
		type: 'secret-text',
		id: 'authKey',
		label: 'Auth Key',
		width: 6,
		default: '',
		isVisibleExpression: ` $(options:version) === 'v3' && ( $(options:securityLevel) === 'authNoPriv' || $(options:securityLevel) === 'authPriv' )`,
		minLength: 8,
		regex: '/^.{8,255}$/',
	},
	{
		type: 'dropdown',
		id: 'privProtocol',
		label: 'Priv Protocol',
		width: 6,
		// Whether DES is selected depends on the connection's config, which these static fields can't see:
		// handleConfigPanel replaces the choices when a config panel opens
		choices: getPrivProtocolChoices(false),
		dynamicChoices: true,
		default: 'aes',
		isVisibleExpression: ` $(options:version) === 'v3' && $(options:securityLevel) === 'authPriv' `,
	},
	{
		type: 'static-text',
		id: 'hint_des_unavailable',
		width: 12,
		label: 'Warning',
		value: 'DES Priv Protocol requires connection to be run with <code>insecure algorithms</code> permissions',
		isVisibleExpression: ` $(options:privProtocol) === 'des' && ${!hasLegacyProviders}`,
	},
	{
		type: 'secret-text',
		id: 'privKey',
		label: 'Priv Key',
		width: 6,
		default: '',
		isVisibleExpression: ` $(options:version) === 'v3' && $(options:securityLevel) === 'authPriv' `,
		minLength: 8,
		regex: '/^.{8,255}$/',
	},
	{
		type: 'checkbox',
		id: 'traps',
		label: 'Listen for Traps',
		default: false,
		width: 6,
	},
	{
		type: 'number',
		id: 'portBind',
		label: 'Listening Port',
		width: 6,
		min: 162,
		max: 65535,
		default: 162,
		isVisibleExpression: `$(options:traps)`,
		description: 'Connection will bind to this port to listen for SNMP Traps & Informs',
	},
	{
		type: 'static-text',
		id: 'linuxPrivilegedPortWarning',
		label: 'Privileged Port Warning',
		value: `This module will attempt to bind to a privileged port (&lt;1024), which requires elevated permissions on Linux. Since you are not running as <code>root</code>, you may need to grant the Node.js binary the <code>CAP_NET_BIND_SERVICE</code> capability. You can do this with one of the following tools: <strong>setcap</strong>, <strong>authbind</strong>. Alternatively use <strong>iptables</strong> to redirect the privileged port to an unprivileged one.`,
		width: 12,
		isVisibleExpression: `${isLinuxUser} && $(options:traps) && $(options:portBind) < 1024`,
	},
	{
		type: 'number',
		id: 'interval',
		label: 'Poll Interval',
		width: 6,
		min: 0,
		max: 3600,
		default: 0,
		description: 'Seconds. Set to 0 to turn polling off.',
	},
	{
		type: 'checkbox',
		id: 'variables',
		label: 'Connection Variables',
		default: false,
		width: 6,
		description: 'Create connection variables for all cached OIDs, they will be polled each interval',
	},
	{
		type: 'static-text',
		id: 'hint_walk_poll_load',
		width: 12,
		label: 'Warning',
		value:
			'Every OID discovered by the configured walk will be polled each interval which may place excessive load on the SNMP agent.',
		isVisibleExpression: `$(options:variables) && $(options:interval) > 0 && length($(options:walk)) > 0`,
	},
	{
		type: 'checkbox',
		id: 'verbose',
		label: 'Verbose Logs',
		default: false,
		width: 6,
	},
]

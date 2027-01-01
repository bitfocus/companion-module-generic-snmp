import {
	InstanceBase,
	InstanceStatus,
	SharedUdpSocket,
	type CompanionConfigPanelContext,
	DropdownChoice,
	createModuleLogger,
} from '@companion-module/base'
import snmp from 'net-snmp'
import PQueue from 'p-queue'
import { ConfigFields, getPrivProtocolChoices } from './configs.js'
import type { ModuleConfig, ModuleSecrets } from './configs.js'
import UpdateActions from './actions.js'
import UpdateFeedbacks, { FeedbackId } from './feedbacks.js'
import { GetVariableDefinitions, GetVariableValues } from './variables.js'
import { UpgradeScripts } from './upgrades.js'
import { StatusManager } from './status.js'
import type { InstanceBaseExt, ModuleTypes } from './types.js'
import { SharedUDPSocketWrapper } from './wrapper.js'
import { FeedbackOidTracker } from './oidtracker.js'
import { trimOid, isValidSnmpOid, validateVarbinds, GET_BATCH_SIZE } from './oidUtils.js'
import { throttle, debounce, chunk } from 'es-toolkit'
import dns from 'dns'
import os from 'os'

export { ConfigFields, UpgradeScripts }

export default class Generic_SNMP extends InstanceBase<ModuleTypes> implements InstanceBaseExt {
	public config!: ModuleConfig
	private secrets!: ModuleSecrets

	private statusManager = new StatusManager(this, { status: InstanceStatus.Connecting, message: 'Initialising' }, 2000)
	/** Map of OIDs with their values, uses OID string as key */
	public oidValues: Map<string, snmp.Varbind> = new Map()
	/** Set of Feedback IDs to be checked after throttle interval */
	private feedbackIdsToCheck: Set<string> = new Set()
	/** Set of OIDs whose connection variable needs republishing after throttle interval */
	private variableOidsToUpdate: Set<string> = new Set()
	public oidTracker = new FeedbackOidTracker()
	private snmpQueue = new PQueue({ concurrency: 1, interval: 10, intervalCap: 1 })
	private agentAddress = '127.0.0.1'

	private pollTimer: NodeJS.Timeout | undefined
	private pollGeneration: number = 0

	private session: snmp.Session | null = null

	private receiver: snmp.ReceiverSession | null = null
	private socketWrapper!: SharedUDPSocketWrapper
	private listeningSocket!: SharedUdpSocket

	public checkFeedbacks(...feedbackTypes: FeedbackId[]): void {
		super.checkFeedbacks(...(feedbackTypes as [FeedbackId]))
	}

	constructor(internal: unknown) {
		super(internal)
	}

	public async init(config: ModuleConfig, _isFirstInit: boolean, secrets: ModuleSecrets): Promise<void> {
		await this.setAgentAddress()
		// the reset configUpdated starts with has nothing to clear yet, and is safe to run
		await this.configUpdated(config, secrets)
	}

	public async configUpdated(config: ModuleConfig, secrets: ModuleSecrets): Promise<void> {
		this.resetConnectionState()

		this.config = config
		this.secrets = secrets

		this.updateActions()
		this.updateFeedbacks()
		// oidValues was cleared above, so this also drops definitions for OIDs that
		// are no longer cached, and clears the lot if the option has been turned off
		this.updateVariableDefinitions()

		await this.initializeConnection()
	}

	public async destroy(): Promise<void> {
		this.log('debug', `destroy ${this.id}:${this.label}`)
		this.statusManager.destroy()
		this.resetConnectionState()
		this.disconnectAgent()
	}

	/**
	 * Drops everything tied to the current session: the cached OIDs, queued and pending
	 * SNMP requests, the poll timer, and the trap listener.
	 *
	 * Does not close the SNMP session itself: destroy calls disconnectAgent for that,
	 * while configUpdated leaves it to connectAgent, which replaces the session anyway.
	 */
	private resetConnectionState(): void {
		this.pollGeneration++
		this.oidValues.clear()
		this.snmpQueue.clear()
		this.debouncedUpdateDefinitions.cancel()
		this.debouncedUpdateVariableDefinitions.cancel()
		this.throttledFeedbackIdCheck.cancel()
		this.throttledUpdateVariableValues.cancel()
		this.variableOidsToUpdate.clear()
		if (this.pollTimer) {
			clearTimeout(this.pollTimer)
			delete this.pollTimer
		}
		this.closeListener()
	}

	private async setAgentAddress(): Promise<void> {
		return new Promise<void>((resolve) => {
			dns.lookup(os.hostname(), (err, addr) => {
				if (err) {
					this.log('warn', `Could not resolve local hostname for agentAddress, defaulting to 127.0.0.1: ${err.message}`)
					return resolve()
				}
				this.agentAddress = addr
				resolve()
			})
		})
	}

	/**
	 * Initialize SNMP agent connection, trap listener, and polling
	 *
	 * Resolves once the session and trap listener are up. The walks and the first poll
	 * carry on in the background: Companion gives init 10 seconds and updateConfig its
	 * default IPC timeout, and treats a late reply as a failed init, stopping the
	 * process. A walk of a large subtree, or of an agent that does not answer, takes
	 * longer than that (one timed out request alone is 5s x 2 tries), so awaiting it
	 * here left the connection restarting every minute.
	 */
	private async initializeConnection(): Promise<void> {
		const generation = this.pollGeneration
		this.connectAgent()

		if (this.config.traps) {
			try {
				await this.createListener()
			} catch (err) {
				if (err instanceof Error) this.log('error', `Could not initialize SNMP Trap listener: ${err.message}`)
				else this.log('error', `Could not initialize SNMP Trap listener: ${err}`)
			}
			if (generation !== this.pollGeneration) return
		}

		this.walkThenPoll(generation).catch((err) => {
			if (generation === this.pollGeneration)
				this.log('error', `Walk and poll failed: ${err instanceof Error ? err.message : String(err)}`)
		})
	}

	/**
	 * Walks each configured OID in turn, then starts polling. Not awaited by
	 * initializeConnection, see there for why.
	 *
	 * @param generation - the poll generation initializeConnection started under; a
	 * config change or destroy bumps it, and this stops at the next check
	 */
	private async walkThenPoll(generation: number): Promise<void> {
		if (this.config.walk) {
			const walkPaths = this.config.walk.split(',').map((oid) => oid.trim())
			for (const oid of walkPaths) {
				if (generation !== this.pollGeneration) break
				try {
					this.log('info', `Walking ${oid}...`)
					await this.walk(oid)
					this.log('info', `Walk of ${oid} complete!`)
				} catch (err) {
					// As in pollOids: a cleared queue rejects this walk when the config
					// changes mid-walk, which is not a failure worth warning about
					if (generation === this.pollGeneration)
						this.log('warn', `Walk failed - ${err instanceof Error ? err.message : String(err)}`)
				}
			}
		}

		if (generation !== this.pollGeneration) return

		if (this.config.interval > 0) {
			this.pollOids().catch(() => {})
		}
	}

	/**
	 * The static ConfigFields can't know this connection's config, so offer DES here while it is selected
	 */
	public handleConfigPanel(ctx: CompanionConfigPanelContext<ModuleTypes>): void {
		ctx.updateChoices('privProtocol', getPrivProtocolChoices(this.config?.privProtocol === 'des'))
	}

	private connectAgent(): void {
		this.disconnectAgent()

		if (this.config.ip === undefined || this.config.ip === '') {
			this.log('warn', 'Please configure your instance')
			this.statusManager.updateStatus(InstanceStatus.BadConfig, 'Missing configuration')
			return
		}

		// create v1/v2c session
		if (this.config.version === 'v1' || this.config.version === 'v2c') {
			const options = {
				port: this.config.port,
				version: this.config.version === 'v1' ? snmp.Version1 : snmp.Version2c,
				trapPort: this.config.trapPort ?? 162,
				timeout: 5000,
			}

			if (this.config.community === undefined || this.config.community === '') {
				this.log('warn', 'When using SNMP v1 or v2c please specify a community.')
				this.statusManager.updateStatus(InstanceStatus.BadConfig, 'Missing community')
				return
			}
			try {
				this.session = snmp.createSession(this.config.ip, this.config.community, options)
				this.statusManager.updateStatus(InstanceStatus.Ok)
				return
			} catch (err) {
				this.log('error', `Failed to create SNMP session: ${err instanceof Error ? err.message : String(err)}`)
				this.statusManager.updateStatus(InstanceStatus.UnknownError, 'Session creation failed')
			}
		}

		// create v3 session
		if (this.config.engineID === undefined || this.config.engineID === '') {
			this.log('warn', 'When using SNMP v3 please specify an Engine ID.')
			this.statusManager.updateStatus(InstanceStatus.BadConfig, 'Missing Engine ID')
			return
		}

		if (this.config.username === undefined || this.config.username === '') {
			this.log('warn', 'When using SNMP v3 please specify a User Name.')
			this.statusManager.updateStatus(InstanceStatus.BadConfig, 'Missing User Name')
			return
		}

		const options = {
			port: this.config.port,
			engineID: this.config.engineID,
			version: snmp.Version3,
			timeout: 5000,
		}
		const user: {
			name: string
			level: snmp.SecurityLevel
			authProtocol?: snmp.AuthProtocols
			authKey?: string
			privProtocol?: snmp.PrivProtocols
			privKey?: string
		} = {
			name: this.config.username,
			level: snmp.SecurityLevel[this.config.securityLevel],
		}

		if (this.config.securityLevel !== 'noAuthNoPriv') {
			if (this.secrets.authKey === undefined || this.secrets.authKey === '') {
				this.log('warn', 'please specify an Auth Key when Security level is authNoPriv or authPriv.')
				this.statusManager.updateStatus(InstanceStatus.BadConfig, 'Missing Auth Key')
				return
			}

			user.authProtocol = snmp.AuthProtocols[this.config.authProtocol]
			user.authKey = this.secrets.authKey

			if (this.config.securityLevel == 'authPriv') {
				if (this.secrets.privKey === undefined || this.secrets.privKey === '') {
					this.log('warn', 'Please specify a Priv Key when Security level is authPriv.')
					this.statusManager.updateStatus(InstanceStatus.BadConfig, 'Missing Priv Key')
					return
				}
				if (!process.execArgv.includes('--openssl-legacy-provider') && this.config.privProtocol == 'des') {
					this.log(
						'error',
						`Process running without --openssl-legacy-provider flag.\nDES priv protocol cannot be used. Enable 'insecure-algorithms' permissions for this connection`,
					)
					this.statusManager.updateStatus(
						InstanceStatus.InsufficientPermissions,
						'Requires --openssl-legacy-provider flag',
					)
					return
				}
				user.privProtocol = snmp.PrivProtocols[this.config.privProtocol]
				user.privKey = this.secrets.privKey
			}
		}

		try {
			this.session = snmp.createV3Session(this.config.ip, user, options)
			this.statusManager.updateStatus(InstanceStatus.Ok)
		} catch (err) {
			this.log('error', `Failed to create SNMPv3 session: ${err instanceof Error ? err.message : String(err)}`)
			this.statusManager.updateStatus(InstanceStatus.ConnectionFailure, 'Session creation failed')
		}
	}

	private disconnectAgent(): void {
		if (this.session) {
			this.session.close()
			this.session = null
		}
		this.statusManager.updateStatus(InstanceStatus.Disconnected)
	}

	private closeListener(): void {
		if (this.receiver) {
			this.receiver.close()
			this.receiver = null
		}

		if (this.socketWrapper) {
			this.socketWrapper.close()
			this.socketWrapper.removeAllListeners()
		}

		if (this.listeningSocket) {
			this.listeningSocket.close()
			this.listeningSocket.removeAllListeners()
		}
	}

	/**
	 * Binds to shared UDP socket, creates SNMP Trap reciever
	 *
	 * @throws If the binding fails
	 */

	private async createListener(): Promise<void> {
		this.closeListener()
		return new Promise<void>((resolve, reject) => {
			this.listeningSocket = this.createSharedUdpSocket('udp4')

			const errorHandler = (err: Error) => {
				this.log('error', `Listener error: ${err.message}`)
				if (this.listeningSocket) this.listeningSocket.removeAllListeners()
				reject(err)
			}
			this.listeningSocket.addListener('error', errorHandler)

			this.listeningSocket.addListener('listening', () => {
				this.listeningSocket.removeListener('error', errorHandler)

				this.socketWrapper = new SharedUDPSocketWrapper(
					this.listeningSocket,
					this.config.portBind || 162,
					this.config.ip, // Only accept traps from this IP
					createModuleLogger('UDP Socket Wrapper'),
				)
				const receiverOptions = {
					port: this.config.portBind || 162,
					dgramModule: this.socketWrapper,
					includeAuthentication: true,
					engineID: this.config.engineID,
				}
				this.receiver = snmp.createReceiver(receiverOptions, (error: Error | null, trap: snmp.Notification) => {
					if (error) {
						if (error instanceof Error) this.log('warn', `SNMP trap error: ${error.message}`)
					} else {
						this.processTrap(trap)
					}
				}) as snmp.ReceiverSession
				this.log('info', `Listening on Port ${this.config.portBind} for Traps from ${this.config.ip}`)
				if (this.config.version === 'v3') {
					this.receiver.getAuthorizer().addUser({
						name: this.config.username,
						level: snmp.SecurityLevel[this.config.securityLevel],
						authProtocol: snmp.AuthProtocols[this.config.authProtocol],
						authKey: this.secrets.authKey,
						privProtocol: snmp.PrivProtocols[this.config.privProtocol],
						privKey: this.secrets.privKey,
					})
				}
				this.receiver.getAuthorizer().addCommunity(this.config.community)
				resolve()
			})

			this.listeningSocket.bind(this.config.portBind || 162)
		})
	}

	/**
	 * Process a received SNMP Trap
	 *
	 * @param trap - The trap or inform to process
	 */
	private processTrap(trap: snmp.Notification): void {
		try {
			if (this.config.verbose) this.log(`debug`, `${snmp.PduType[trap.pdu.type]} received`)
			if (this.config.verbose) this.log('debug', JSON.stringify(trap))
			if (Array.isArray(trap.pdu.varbinds)) {
				trap.pdu.varbinds.forEach((varbind, index) => {
					this.handleVarbind(varbind, index)
				})
			}
		} catch (error) {
			this.log('error', `processTrap error: ${error instanceof Error ? error.message : error}`)
		}
	}

	/**
	 * Processes a single SNMP varbind, checks the type of
	 * and storing it in the OID value cache. Triggers feedback checks for any
	 * feedbacks watching the varbind's OID.
	 *
	 *
	 * @param varbind - The varbind to process
	 * @param index - The index of the varbind in its parent array, used for logging
	 */

	private handleVarbind(varbind: snmp.Varbind, index: number): void {
		// NoSuchObject, NoSuchInstance or EndOfMibView: SNMPv2's way of saying this one
		// OID does not exist, while still answering the rest of the request
		if (snmp.isVarbindError(varbind)) {
			this.dropOid(varbind.oid, snmp.varbindError(varbind))
			return
		}
		if ('value' in varbind && 'type' in varbind && varbind.type !== undefined) {
			this.log(
				'info',
				`VarBind [${index}] OID: ${varbind.oid} type: ${snmp.ObjectType[varbind.type]} value: ${varbind.value}`,
			)
			const isNew = !this.oidValues.has(varbind.oid)
			this.oidValues.set(varbind.oid, varbind)
			if (isNew) {
				this.debouncedUpdateDefinitions()
				if (this.config.variables) this.debouncedUpdateVariableDefinitions()
			}
			if (this.config.variables) {
				this.variableOidsToUpdate.add(varbind.oid)
				this.throttledUpdateVariableValues()
			}
			this.oidTracker.getFeedbackIdsForOid(varbind.oid).forEach((id) => this.feedbackIdsToCheck.add(id))
			if (this.feedbackIdsToCheck.size > 0) this.throttledFeedbackIdCheck()
		}
	}

	/**
	 * Forgets an OID the agent says does not exist. Rows of dynamic tables, such as
	 * tcpConnTable, come and go, and a walk caches whatever was there at the time.
	 *
	 * Removing it from the cache stops it being polled, and removes its connection
	 * variable. An OID a feedback watches is still polled, and is cached again if the
	 * agent answers for it later.
	 *
	 * @param oid - the OID to forget
	 * @param reason - what the agent said, for the log
	 */
	private dropOid(oid: string, reason: string): void {
		if (!this.oidValues.delete(oid)) {
			// not cached, so a feedback watching it: this repeats every poll, keep it quiet
			if (this.config.verbose) this.log('debug', `${reason}, not caching`)
			return
		}
		this.log('info', `${reason}, the agent no longer has it, dropped from the cache`)
		this.variableOidsToUpdate.delete(oid)
		this.debouncedUpdateDefinitions()
		if (this.config.variables) this.debouncedUpdateVariableDefinitions()
		this.oidTracker.getFeedbackIdsForOid(oid).forEach((id) => this.feedbackIdsToCheck.add(id))
		if (this.feedbackIdsToCheck.size > 0) this.throttledFeedbackIdCheck()
	}

	/**
	 * Set an SNMP OID value on the target device
	 *
	 * @param oid - The SNMP OID to set
	 * @param type - The SNMP data type (e.g., snmp.ObjectType.Integer, snmp.ObjectType.OctetString)
	 * @param value - The value to set
	 * @throws If the OID is invalid or the SNMP set operation fails
	 */

	public async setOid(
		oid: string,
		type: snmp.ObjectType,
		value: snmp.VarbindValue,
		signal?: AbortSignal,
	): Promise<void> {
		oid = trimOid(oid)
		if (!isValidSnmpOid(oid)) throw new Error(`Invalid OID: ${oid}`)
		await this.snmpQueue.add(
			async () => {
				return new Promise<void>((resolve, reject) => {
					if (this.session == null) return reject(new Error('SNMP session not initialized'))

					this.session.set([{ oid, type, value }], (error) => {
						if (error) return reject(error)
						if (this.config.verbose) this.log('debug', `Set OID: ${oid} type: ${type} value: ${value}`)
						resolve()
					})
				})
			},
			{ priority: 1, signal },
		)
	}

	/**
	 * Get SNMP OID values from the target device, {@link GET_BATCH_SIZE} per request
	 *
	 * @param oids - The SNMP OIDs to get
	 * @param signal - Optional AbortSignal to drop the request from the queue
	 * @throws The first error if every OID fitted in one request, the abort or timeout that
	 *   stopped the remaining requests, or else an error counting the requests that failed
	 */

	public async getOid(oids: string[], signal?: AbortSignal): Promise<void> {
		oids = oids.reduce((acc: string[], oid) => {
			oid = trimOid(oid)
			if (!isValidSnmpOid(oid)) {
				this.log('warn', `Invalid OID skipped: ${oid}`)
				return acc
			}
			acc.push(oid)
			return acc
		}, [])

		if (oids.length === 0) return

		const generation = this.pollGeneration
		const pending = chunk(oids, GET_BATCH_SIZE)
		const failures: unknown[] = []
		let requests = 0
		while (pending.length > 0) {
			const batch = pending.shift()!
			// Each batch is queued only once the last is done, so clear() drops at most the
			// one waiting. Without this a config change mid-poll would carry on sending the
			// old config's OIDs through the new session.
			if (generation !== this.pollGeneration) throw new DOMException('The connection was reset', 'AbortError')
			requests++
			try {
				await this.getOidBatch(batch, signal)
			} catch (err) {
				// An abort or a cleared queue means the result is no longer wanted, and a
				// timeout means the agent is not answering: another 5s x 2 tries for each
				// remaining batch would hold a poll of 10,000 OIDs for over an hour.
				if (!(err instanceof Error) || err.name === 'AbortError' || err.name === 'RequestTimedOutError') throw err
				// The reply would not fit in the agent's message size limit. Ask again in
				// halves, next in line so the OIDs stay in order, down to one OID a request
				if (isTooBig(err) && batch.length > 1) {
					const half = Math.ceil(batch.length / 2)
					if (this.config.verbose)
						this.log(
							'debug',
							`Reply to ${batch.length} OIDs was too big, retrying as ${half} and ${batch.length - half}`,
						)
					pending.unshift(batch.slice(0, half), batch.slice(half))
					continue
				}
				// SNMPv1 refuses the whole request when one OID does not exist, naming it.
				// Drop that one and ask again for the rest, so they still get their values
				const missing = noSuchNameOid(err)
				if (missing !== undefined && batch.includes(missing)) {
					this.dropOid(missing, err.message)
					const rest = batch.filter((oid) => oid !== missing)
					if (rest.length > 0) pending.unshift(rest)
					continue
				}
				// Anything else is the agent refusing this batch, so carry on with the rest
				failures.push(err)
			}
		}

		if (failures.length === 0) return
		if (requests === 1) throw failures[0]
		const first = failures[0] instanceof Error ? failures[0].message : String(failures[0])
		throw new Error(`${failures.length} of ${requests} GET requests failed, first: ${first}`, {
			cause: failures[0],
		})
	}

	/**
	 * One GET request, small enough to fit in a datagram. Queued separately from the
	 * other batches, so an action's request waits behind one batch rather than a whole
	 * poll.
	 */
	private async getOidBatch(oids: string[], signal?: AbortSignal): Promise<void> {
		return await this.snmpQueue.add(
			async () => {
				return new Promise<void>((resolve, reject) => {
					if (this.session == null) return reject(new Error('SNMP session not initialized'))
					this.session.get(oids, (error, varbinds) => {
						if (error) return reject(error)

						if (Array.isArray(varbinds)) {
							varbinds.forEach((varbind, index) => {
								this.handleVarbind(varbind, index)
							})
						}
						resolve()
					})
				})
			},
			{ priority: 0, signal },
		)
	}

	/**
	 * Walk the MIB tree from specified OID
	 *
	 * @param oid - The SNMP OID to walk from
	 * @throws {Error} If the OID is invalid or the SNMP walk operation fails
	 */

	public async walk(oid: string, signal?: AbortSignal): Promise<void> {
		oid = trimOid(oid)
		if (!isValidSnmpOid(oid)) throw new Error(`Invalid OID: ${oid}, walk cancelled`)
		return await this.snmpQueue.add(
			async () => {
				return new Promise<void>((resolve, reject) => {
					const feedCb = (varbinds: snmp.Varbind[]) => {
						varbinds.forEach((varbind, index) => this.handleVarbind(varbind, index))
					}
					const doneCb = (error: Error | null) => {
						if (error) return reject(error)
						resolve()
					}
					if (this.session == null) return reject(new Error('SNMP session not initialized'))

					this.session.walk(oid, feedCb, doneCb)
				})
			},
			{ priority: 0, signal },
		)
	}

	/**
	 * Sends an SNMP INFORM notification.
	 *
	 * @param typeOrOid - Either a numeric {@link snmp.TrapType} value
	 *   for a generic inform, or an OID string for an enterprise-specific inform.
	 * @param varbinds - Optional list of variable bindings to include
	 *   with the inform. Only used when `typeOrOid` is an OID string.
	 * @returns Resolves when the inform is acknowledged, or rejects on error.
	 */

	public async sendInform(
		typeOrOid: snmp.TrapType | string,
		varbinds: snmp.Varbind[] = [],
		signal?: AbortSignal,
	): Promise<void> {
		return await this.snmpQueue.add(
			async () => {
				return new Promise<void>((resolve, reject) => {
					if (typeof typeOrOid === 'string') {
						typeOrOid = trimOid(typeOrOid)
						if (!isValidSnmpOid(typeOrOid)) return reject(new Error(`Invalid Enterprise OID: ${typeOrOid}`))
					}
					if (this.session == null) return reject(new Error('SNMP session not initialized'))

					const validatedVarBinds = validateVarbinds(varbinds)

					this.session.inform(typeOrOid, validatedVarBinds, (error) => {
						if (error) return reject(error)
						this.log(
							'info',
							`Inform sent: ${typeof typeOrOid === 'number' ? snmp.TrapType[typeOrOid] : typeOrOid}${validatedVarBinds.length > 0 ? `\n${JSON.stringify(validatedVarBinds)}` : ''}`,
						)
						resolve()
					})
				})
			},
			{ priority: 2, signal },
		)
	}
	/**
	 * Sends an SNMP TRAP notification.
	 *
	 * @param typeOrOid - Either a numeric {@link snmp.TrapType} value
	 *   for a generic inform, or an OID string for an enterprise-specific inform.
	 * @param varbinds - Optional list of variable bindings
	 *   to include with the trap. Only used when `typeOrOid` is an OID string.
	 * @returns Resolves when the trap is sent, or rejects on error.
	 */
	public async sendTrap(
		typeOrOid: snmp.TrapType | string,
		varbinds: snmp.Varbind[] = [],
		signal?: AbortSignal,
	): Promise<void> {
		return await this.snmpQueue.add(
			async () => {
				return new Promise<void>((resolve, reject) => {
					if (typeof typeOrOid === 'string') {
						typeOrOid = trimOid(typeOrOid)
						if (!isValidSnmpOid(typeOrOid)) return reject(new Error(`Invalid Enterprise OID: ${typeOrOid}`))
					}
					if (this.session == null) return reject(new Error('SNMP session not initialized'))

					const validatedVarBinds = validateVarbinds(varbinds)

					this.session.trap(typeOrOid, validatedVarBinds, this.agentAddress, (error) => {
						if (error) return reject(error)

						this.log(
							'info',
							`Trap sent: ${typeof typeOrOid === 'number' ? snmp.TrapType[typeOrOid] : typeOrOid}${validatedVarBinds.length > 0 ? `\n${JSON.stringify(validatedVarBinds)}` : ''}`,
						)
						resolve()
					})
				})
			},
			{ priority: 3, signal },
		)
	}

	/**
	 * Returns a list of dropdown choices from the cached OID values map,
	 * one entry per OID key.
	 * @param types snmp Object types to include in the returned dropdown. If empty all types included
	 */
	public getOidChoices(...types: snmp.ObjectType[]): DropdownChoice[] {
		return Array.from(this.oidValues.entries())
			.filter(([, varbind]) => types.length === 0 || (varbind.type !== undefined && types.includes(varbind.type)))
			.map(([oid, varbind]) => ({
				id: oid,
				label: types.length === 1 ? oid : `${oid} (${snmp.ObjectType[varbind.type!]})`,
			}))
	}

	/**
	 * The set of OIDs a poll should request.
	 *
	 * Normally this is just the OIDs a feedback is watching. With connection variables
	 * enabled every cached OID is polled as well, since each one is published as a
	 * variable that needs refreshing.
	 *
	 * The feedback OIDs stay in the list either way. An OID a feedback watches is not
	 * necessarily in oidValues, because a varbind that came back NoSuchObject,
	 * NoSuchInstance or EndOfMibView is deliberately not cached, and one that has never
	 * been reached has nothing to cache. Polling oidValues alone would drop those OIDs
	 * permanently and the feedback could never recover.
	 */
	private getOidsToPoll(): string[] {
		const trackedOids = this.oidTracker.getOidsToPoll
		if (!this.config.variables) return trackedOids
		return Array.from(new Set([...this.oidValues.keys(), ...trackedOids]))
	}

	private async pollOids(): Promise<void> {
		const generation = this.pollGeneration
		const oids = this.getOidsToPoll()
		if (oids.length > 0) {
			try {
				await this.getOid(oids)
			} catch (err) {
				// p-queue 10 rejects the waiting tasks that clear() removes, so a poll in
				// flight when configUpdated() or destroy() runs lands here. That is
				// deliberate teardown, not a device failure, and the generation bump is
				// what tells them apart. On 9.x those promises never settled at all.
				if (generation === this.pollGeneration)
					this.log('warn', `Poll failed: ${err instanceof Error ? err.message : String(err)}`)
			}
		}

		// Abort if configUpdated() or destory() fired while awaiting getOid
		if (generation !== this.pollGeneration) return
		if (this.config.interval > 0) {
			this.pollTimer = setTimeout(() => {
				this.pollOids().catch(() => {})
			}, this.config.interval * 1000)
		}
	}

	private throttledFeedbackIdCheck = throttle(
		() => {
			if (this.config.verbose)
				this.log('debug', `Checking feedbacks for IDs: ${[...this.feedbackIdsToCheck].join(', ')}`)
			this.checkFeedbacksById(...this.feedbackIdsToCheck)
			this.feedbackIdsToCheck.clear()
		},
		30,
		{ edges: ['trailing'] },
	)

	private updateActions(): void {
		this.setActionDefinitions(UpdateActions(this))
	}

	private updateFeedbacks(): void {
		this.setFeedbackDefinitions(UpdateFeedbacks(this))
	}

	/**
	 * Publishes a connection variable for every cached OID, and seeds their values.
	 *
	 * Definitions without values would leave the variables blank until the first poll
	 * completes, and with polling turned off they would stay blank forever, so the
	 * current cache contents are published at the same time.
	 */
	private updateVariableDefinitions(): void {
		this.setVariableDefinitions(GetVariableDefinitions(this))
		this.updateVariableValues()
	}

	private updateVariableValues(): void {
		this.setVariableValues(GetVariableValues(this))
	}

	/**
	 * Republishes the connection variables for the OIDs cached since the last run.
	 *
	 * Every varbind reaching the cache queues its own OID, whether it arrived from a
	 * poll, a trap, an inform or a get, so a value that changes between polls is not
	 * left stale. The throttle only coalesces the burst a walk or a multi OID get
	 * produces; it is deliberately short, matching throttledFeedbackIdCheck, because
	 * the payload is a handful of OIDs rather than the whole cache.
	 */
	private throttledUpdateVariableValues = throttle(
		() => {
			this.setVariableValues(GetVariableValues(this, this.variableOidsToUpdate))
			this.variableOidsToUpdate.clear()
		},
		30,
		{ edges: ['trailing'] },
	)

	/**
	 * Debounced function that updates the connection variable definitions.
	 *
	 * Kept separate from debouncedUpdateDefinitions, and on a shorter delay, so a walk
	 * publishes its variables promptly without redefining them once per returned varbind.
	 */
	private debouncedUpdateVariableDefinitions = debounce(() => {
		this.updateVariableDefinitions()
	}, 500)

	/**
	 * Debounced function that updates action and feedback definitions.
	 */

	private debouncedUpdateDefinitions = debounce(() => {
		this.updateActions()
		this.updateFeedbacks()
	}, 1000)
}

/** The agent's reply would have exceeded its maximum message size (SNMP error status tooBig) */
function isTooBig(err: Error): boolean {
	return (
		err.name === 'RequestFailedError' && (err as Partial<snmp.RequestFailedError>).status === snmp.ErrorStatus.TooBig
	)
}

/**
 * The OID an SNMPv1 noSuchName error names, if it names one. net-snmp puts it only in
 * the message, as `NoSuchName: <oid>`, and leaves it off when the agent gave no error
 * index.
 */
function noSuchNameOid(err: Error): string | undefined {
	if (err.name !== 'RequestFailedError') return undefined
	if ((err as Partial<snmp.RequestFailedError>).status !== snmp.ErrorStatus.NoSuchName) return undefined
	const prefix = 'NoSuchName: '
	return err.message.startsWith(prefix) ? err.message.slice(prefix.length) : undefined
}

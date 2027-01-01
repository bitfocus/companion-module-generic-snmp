import snmp from 'net-snmp'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ---------------------------------------------------------------------------
// Mock @companion-module/base BEFORE importing the module under test
// ---------------------------------------------------------------------------

vi.mock('@companion-module/base', () => {
	class InstanceBase {
		id = 'test-instance'
		label = 'test'
		log = vi.fn()
		updateStatus = vi.fn()
		checkFeedbacks = vi.fn()
		checkFeedbacksById = vi.fn()
		setActionDefinitions = vi.fn()
		setFeedbackDefinitions = vi.fn()
		setVariableDefinitions = vi.fn()
		setVariableValues = vi.fn()
		createSharedUdpSocket = vi.fn()
		constructor(_internal: unknown) {}
	}
	return {
		InstanceBase,
		InstanceStatus: { Ok: 'ok', Disconnected: 'disconnected', BadConfig: 'bad_config' },
	}
})

vi.mock('../configs.js', () => ({
	ConfigFields: [],
	getPrivProtocolChoices: vi.fn((isDesSelected: boolean) => [
		{ id: 'aes', label: 'AES' },
		...(isDesSelected ? [{ id: 'des', label: 'DES' }] : []),
	]),
}))

vi.mock('../actions.js', () => ({ default: () => ({}) }))
vi.mock('../feedbacks.js', () => ({ default: () => ({}) }))
vi.mock('../upgrades.js', () => ({ default: [] }))

vi.mock('dns', () => ({
	default: { lookup: vi.fn((_host, cb) => cb(null, '127.0.0.1')) },
}))

import Generic_SNMP from '../index.js'
import { GET_BATCH_SIZE } from '../oidUtils.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const BASE_CONFIG = {
	ip: '192.168.1.1',
	port: 161,
	trapPort: 162,
	portBind: 162,
	version: 'v2c' as const,
	community: 'public',
	securityLevel: 'noAuthNoPriv',
	authProtocol: 'md5',
	privProtocol: 'des',
	engineID: '',
	username: '',
	traps: false,
	walk: '',
	interval: 0,
	variables: false,
	verbose: false,
}

const BASE_SECRETS = { authKey: '', privKey: '' }

function makeInstance(): Generic_SNMP {
	return new Generic_SNMP(null)
}

/** Create a minimal valid varbind */
function makeVarbind(oid: string, type: snmp.ObjectType, value: unknown): snmp.Varbind {
	return { oid, type, value } as snmp.Varbind
}

/** Mock a session object with spies */
function makeMockSession() {
	return {
		close: vi.fn(),
		get: vi.fn(),
		set: vi.fn(),
		walk: vi.fn(),
		inform: vi.fn(),
		trap: vi.fn(),
	}
}

// ---------------------------------------------------------------------------
// handleConfigPanel
// ---------------------------------------------------------------------------

describe('handleConfigPanel', () => {
	function makeContext() {
		return { signal: new AbortController().signal, updateChoices: vi.fn(), updateText: vi.fn(), onButtonPress: vi.fn() }
	}

	// The static ConfigFields can't see the config, so a saved DES selection would have no choice to show
	it('offers DES while the saved config has it selected', () => {
		const instance = makeInstance()
		instance.config = { ...BASE_CONFIG, privProtocol: 'des' } as any
		const ctx = makeContext()
		instance.handleConfigPanel(ctx)
		expect(ctx.updateChoices).toHaveBeenCalledExactlyOnceWith('privProtocol', [
			{ id: 'aes', label: 'AES' },
			{ id: 'des', label: 'DES' },
		])
	})

	it('leaves DES to the process when it is not selected', () => {
		const instance = makeInstance()
		instance.config = { ...BASE_CONFIG, privProtocol: 'aes' } as any
		const ctx = makeContext()
		instance.handleConfigPanel(ctx)
		expect(ctx.updateChoices).toHaveBeenCalledExactlyOnceWith('privProtocol', [{ id: 'aes', label: 'AES' }])
	})
})

// ---------------------------------------------------------------------------
// getOidChoices
// ---------------------------------------------------------------------------

describe('getOidChoices', () => {
	let instance: Generic_SNMP

	beforeEach(() => {
		instance = makeInstance()
		instance.oidValues.set('1.3.6.1.1', makeVarbind('1.3.6.1.1', snmp.ObjectType.Integer, 1))
		instance.oidValues.set('1.3.6.1.2', makeVarbind('1.3.6.1.2', snmp.ObjectType.OctetString, 'hello'))
		instance.oidValues.set('1.3.6.1.3', makeVarbind('1.3.6.1.3', snmp.ObjectType.Integer, 42))
	})

	it('returns all OIDs when no type filter is provided', () => {
		expect(instance.getOidChoices()).toHaveLength(3)
	})

	it('filters by a single type and omits the type label', () => {
		const choices = instance.getOidChoices(snmp.ObjectType.Integer)
		expect(choices).toHaveLength(2)
		choices.forEach((c) => expect(c.label).toBe(c.id))
	})

	it('includes the type name in the label when multiple types are requested', () => {
		const choices = instance.getOidChoices(snmp.ObjectType.Integer, snmp.ObjectType.OctetString)
		const octetChoice = choices.find((c) => c.id === '1.3.6.1.2')
		expect(octetChoice?.label).toContain('OctetString')
	})

	it('includes the type name in the label when no filter is applied', () => {
		const choices = instance.getOidChoices()
		choices.forEach((c) => expect(c.label).toMatch(/\(.+\)/))
	})

	it('returns an empty array when no OIDs match the type filter', () => {
		expect(instance.getOidChoices(snmp.ObjectType.IpAddress)).toHaveLength(0)
	})

	it('returns correct id and label shape', () => {
		const [choice] = instance.getOidChoices(snmp.ObjectType.Integer)
		expect(choice).toHaveProperty('id')
		expect(choice).toHaveProperty('label')
		expect(choice.id).toMatch(/^1\.3\.6\.1/)
	})
})

// ---------------------------------------------------------------------------
// handleVarbind (tested via its observable side-effects)
// ---------------------------------------------------------------------------

describe('handleVarbind', () => {
	let instance: Generic_SNMP
	const handle = (inst: Generic_SNMP, varbind: snmp.Varbind, index = 0) => (inst as any).handleVarbind(varbind, index)

	beforeEach(async () => {
		vi.useFakeTimers()
		instance = makeInstance()
		;(instance as any).config = BASE_CONFIG
		;(instance as any).secrets = BASE_SECRETS
		await vi.runAllTimersAsync()
		;(instance as any).statusManager['setNewStatus'].mock?.mockClear?.()
	})

	afterEach(() => {
		;(instance as any).throttledFeedbackIdCheck.cancel()
		;(instance as any).statusManager.setNewStatus.flush()
		vi.useRealTimers()
	})

	it('caches a valid varbind in oidValues', () => {
		handle(instance, makeVarbind('1.3.6.1.1', snmp.ObjectType.Integer, 5))
		expect(instance.oidValues.has('1.3.6.1.1')).toBe(true)
	})

	it('updates an existing OID entry', () => {
		handle(instance, makeVarbind('1.3.6.1.1', snmp.ObjectType.Integer, 1))
		handle(instance, makeVarbind('1.3.6.1.1', snmp.ObjectType.Integer, 99))
		expect((instance.oidValues.get('1.3.6.1.1') as snmp.Varbind).value).toBe(99)
	})

	it('does not cache NoSuchObject type', () => {
		handle(instance, makeVarbind('1.3.6.1.1', snmp.ObjectType.NoSuchObject, null))
		expect(instance.oidValues.has('1.3.6.1.1')).toBe(false)
	})

	it('does not cache NoSuchInstance type', () => {
		handle(instance, makeVarbind('1.3.6.1.1', snmp.ObjectType.NoSuchInstance, null))
		expect(instance.oidValues.has('1.3.6.1.1')).toBe(false)
	})

	it('does not cache EndOfMibView type', () => {
		handle(instance, makeVarbind('1.3.6.1.1', snmp.ObjectType.EndOfMibView, null))
		expect(instance.oidValues.has('1.3.6.1.1')).toBe(false)
	})

	it('queues feedback checks for registered watchers', () => {
		instance.oidTracker.addFeedback('fb1', '1.3.6.1.1', false)
		handle(instance, makeVarbind('1.3.6.1.1', snmp.ObjectType.Integer, 1))
		expect((instance as any).feedbackIdsToCheck.has('fb1')).toBe(true)
	})

	it('does not queue feedback check when no watchers are registered', () => {
		handle(instance, makeVarbind('1.3.6.1.9', snmp.ObjectType.Integer, 1))
		expect((instance as any).feedbackIdsToCheck.size).toBe(0)
	})

	// SNMPv2 answers the rest of a request and marks just the missing OID. Rows of
	// dynamic tables vanish after a walk caches them, as a user's tcpConnTable rows did
	describe('an OID the agent no longer has', () => {
		const OID = '1.3.6.1.2.1.6.13.1.1.0.0.0.0.9000.0.0.0.0.0'

		beforeEach(() => {
			handle(instance, makeVarbind(OID, snmp.ObjectType.Integer, 2))
			;(instance.log as any).mockClear()
		})

		it.each(['NoSuchInstance', 'NoSuchObject', 'EndOfMibView'] as const)(
			'is dropped from the cache, so it is no longer polled, on %s',
			(type) => {
				handle(instance, makeVarbind(OID, snmp.ObjectType[type], null))
				expect(instance.oidValues.has(OID)).toBe(false)
				expect((instance as any).getOidsToPoll()).not.toContain(OID)
			},
		)

		it('loses its connection variable', async () => {
			;(instance as any).config = { ...BASE_CONFIG, variables: true }
			handle(instance, makeVarbind(OID, snmp.ObjectType.NoSuchInstance, null))
			await vi.advanceTimersByTimeAsync(500)
			expect((instance.setVariableDefinitions as any).mock.lastCall[0]).not.toHaveProperty(OID)
		})

		it('rechecks the feedbacks watching it, and keeps polling it for them', () => {
			instance.oidTracker.addFeedback('fb1', OID, true)
			;(instance as any).feedbackIdsToCheck.clear()
			handle(instance, makeVarbind(OID, snmp.ObjectType.NoSuchInstance, null))
			expect((instance as any).feedbackIdsToCheck.has('fb1')).toBe(true)
			expect((instance as any).getOidsToPoll()).toContain(OID)
		})

		it('is logged once, not on every poll after', () => {
			handle(instance, makeVarbind(OID, snmp.ObjectType.NoSuchInstance, null))
			handle(instance, makeVarbind(OID, snmp.ObjectType.NoSuchInstance, null))
			const logged = (instance.log as any).mock.calls.filter((c: unknown[]) => c[0] !== 'debug')
			expect(logged).toStrictEqual([
				['info', `NoSuchInstance: ${OID}, the agent no longer has it, dropped from the cache`],
			])
		})
	})
})

// ---------------------------------------------------------------------------
// setOid
// ---------------------------------------------------------------------------

describe('setOid', () => {
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>

	beforeEach(() => {
		instance = makeInstance()
		session = makeMockSession()
		;(instance as any).config = BASE_CONFIG
		;(instance as any).secrets = BASE_SECRETS
		;(instance as any).session = session
	})

	it('calls session.set with the correct varbind', async () => {
		session.set.mockImplementation((_varbinds: snmp.Varbind[], cb: (err: Error | null) => void) => cb(null))
		await instance.setOid('1.3.6.1.1', snmp.ObjectType.Integer, 42)
		expect(session.set).toHaveBeenCalledWith(
			[{ oid: '1.3.6.1.1', type: snmp.ObjectType.Integer, value: 42 }],
			expect.any(Function),
		)
	})

	it('strips leading dots from the OID', async () => {
		session.set.mockImplementation((_varbinds: snmp.Varbind[], cb: (err: Error | null) => void) => cb(null))
		await instance.setOid('.1.3.6.1.1', snmp.ObjectType.Integer, 1)
		expect(session.set).toHaveBeenCalledWith(
			expect.arrayContaining([expect.objectContaining({ oid: '1.3.6.1.1' })]),
			expect.any(Function),
		)
	})

	it('rejects when the OID is invalid', async () => {
		await expect(instance.setOid('not-an-oid', snmp.ObjectType.Integer, 1)).rejects.toThrow(/Invalid OID/)
	})

	it('rejects when the session is null', async () => {
		;(instance as any).session = null
		await expect(instance.setOid('1.3.6.1.1', snmp.ObjectType.Integer, 1)).rejects.toThrow(/session not initialized/)
	})

	it('rejects when the session returns an error', async () => {
		session.set.mockImplementation((_varbinds: snmp.Varbind[], cb: (err: Error | null) => void) =>
			cb(new Error('network failure')),
		)
		await expect(instance.setOid('1.3.6.1.1', snmp.ObjectType.Integer, 1)).rejects.toThrow('network failure')
	})
})

// ---------------------------------------------------------------------------
// getOid
// ---------------------------------------------------------------------------

describe('getOid', () => {
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>

	beforeEach(() => {
		instance = makeInstance()
		;(instance as any).config = BASE_CONFIG
		session = makeMockSession()
		;(instance as any).session = session
	})

	it('calls session.get with the correct OIDs', async () => {
		session.get.mockImplementation((_oids: string[], cb: (err: Error | null, varbinds: snmp.Varbind[]) => void) =>
			cb(null, []),
		)
		await instance.getOid(['1.3.6.1.1'])
		expect(session.get).toHaveBeenCalledWith(['1.3.6.1.1'], expect.any(Function))
	})

	it('accepts a spread array of OIDs', async () => {
		session.get.mockImplementation((_oids: string[], cb: (err: Error | null, varbinds: snmp.Varbind[]) => void) =>
			cb(null, []),
		)
		await instance.getOid(['1.3.6.1.1', '1.3.6.1.2'])
		expect(session.get).toHaveBeenCalledWith(['1.3.6.1.1', '1.3.6.1.2'], expect.any(Function))
	})

	it('skips invalid OIDs and logs a warning', async () => {
		session.get.mockImplementation((_oids: string[], cb: (err: Error | null, varbinds: snmp.Varbind[]) => void) =>
			cb(null, []),
		)
		await instance.getOid(['1.3.6.1.1', 'bad-oid'])
		expect(session.get).toHaveBeenCalledWith(['1.3.6.1.1'], expect.any(Function))
		expect(instance.log).toHaveBeenCalledWith('warn', expect.stringContaining('bad-oid'))
	})

	it('returns early without calling session.get when all OIDs are invalid', async () => {
		await instance.getOid(['not-valid'])
		expect(session.get).not.toHaveBeenCalled()
	})

	it('caches the returned varbinds', async () => {
		const varbind = makeVarbind('1.3.6.1.1', snmp.ObjectType.Integer, 7)
		session.get.mockImplementation((_oids: string[], cb: (err: Error | null, varbinds: snmp.Varbind[]) => void) =>
			cb(null, [varbind]),
		)
		await instance.getOid(['1.3.6.1.1'])
		expect(instance.oidValues.has('1.3.6.1.1')).toBe(true)
	})

	it('rejects when the session is null', async () => {
		;(instance as any).session = null
		await expect(instance.getOid(['1.3.6.1.1'])).rejects.toThrow(/session not initialized/)
	})

	// A poll with connection variables on requests every cached OID. A user's walk of a
	// vendor subtree cached 11,529, and as one GET that failed every poll with
	// "send EMSGSIZE": the request was larger than a UDP datagram can be.
	describe('in batches', () => {
		const oidList = (n: number) => Array.from({ length: n }, (_, i) => `1.3.6.1.4.1.26560.1.${i + 1}`)
		const namedError = (name: string, message: string) => Object.assign(new Error(message), { name })
		type GetCb = (err: Error | null, varbinds: snmp.Varbind[]) => void

		it(`sends at most ${GET_BATCH_SIZE} OIDs per request, in order, and caches them all`, async () => {
			session.get.mockImplementation((oids: string[], cb: GetCb) =>
				cb(
					null,
					oids.map((oid) => makeVarbind(oid, snmp.ObjectType.Integer, 1)),
				),
			)
			const oids = oidList(GET_BATCH_SIZE * 2 + 10)
			await instance.getOid(oids)

			expect(session.get.mock.calls.map((c) => c[0])).toStrictEqual([
				oids.slice(0, GET_BATCH_SIZE),
				oids.slice(GET_BATCH_SIZE, GET_BATCH_SIZE * 2),
				oids.slice(GET_BATCH_SIZE * 2),
			])
			expect(instance.oidValues.size).toBe(oids.length)
		})

		it('still requests the other batches when the agent refuses one', async () => {
			let call = 0
			session.get.mockImplementation((oids: string[], cb: GetCb) => {
				if (call++ === 1) return cb(namedError('RequestFailedError', 'GenErr'), [])
				cb(
					null,
					oids.map((oid) => makeVarbind(oid, snmp.ObjectType.Integer, 1)),
				)
			})
			const oids = oidList(GET_BATCH_SIZE * 3)

			await expect(instance.getOid(oids)).rejects.toThrow('1 of 3 GET requests failed, first: GenErr')
			expect(session.get).toHaveBeenCalledTimes(3)
			expect(instance.oidValues.size).toBe(GET_BATCH_SIZE * 2)
		})

		describe('when the reply is too big for the agent', () => {
			const tooBig = () =>
				Object.assign(namedError('RequestFailedError', 'TooBig (in response to request)'), {
					status: snmp.ErrorStatus.TooBig,
				})

			it('asks again in halves until the replies fit, keeping the OIDs in order', async () => {
				// an agent that can only fit 10 values in a reply
				session.get.mockImplementation((oids: string[], cb: GetCb) => {
					if (oids.length > 10) return cb(tooBig(), [])
					cb(
						null,
						oids.map((oid) => makeVarbind(oid, snmp.ObjectType.Integer, 1)),
					)
				})
				const oids = oidList(GET_BATCH_SIZE)
				await instance.getOid(oids)

				const sizes = session.get.mock.calls.map((c) => c[0].length)
				expect(sizes).toStrictEqual([25, 13, 7, 6, 12, 6, 6])
				const answered = session.get.mock.calls.map((c) => c[0]).filter((batch) => batch.length <= 10)
				expect(answered.flat()).toStrictEqual(oids)
				expect(instance.oidValues.size).toBe(oids.length)
			})

			it('gives up on an OID whose value alone is too big, rather than retrying it for ever', async () => {
				const error = tooBig()
				session.get.mockImplementation((_oids: string[], cb: GetCb) => cb(error, []))

				await expect(instance.getOid(oidList(1))).rejects.toBe(error)
				expect(session.get).toHaveBeenCalledTimes(1)
			})

			it('counts each OID it gave up on, and the requests it took', async () => {
				session.get.mockImplementation((_oids: string[], cb: GetCb) => cb(tooBig(), []))

				await expect(instance.getOid(oidList(2))).rejects.toThrow('2 of 3 GET requests failed, first: TooBig')
			})
		})

		// SNMPv1 has no per OID exception: one missing OID fails the whole request, naming
		// it. Seen as "Poll failed: 16 of 461 GET requests failed, first: NoSuchName: ..."
		describe('when SNMPv1 refuses a batch over one missing OID', () => {
			const noSuchName = (oid?: string) =>
				Object.assign(namedError('RequestFailedError', oid ? `NoSuchName: ${oid}` : 'NoSuchName'), {
					status: snmp.ErrorStatus.NoSuchName,
				})
			/** An agent without the given OIDs, refusing a request naming the first it finds */
			const agentWithout = (gone: string[]) => (oids: string[], cb: GetCb) => {
				const missing = oids.find((oid) => gone.includes(oid))
				if (missing) return cb(noSuchName(missing), [])
				cb(
					null,
					oids.map((oid) => makeVarbind(oid, snmp.ObjectType.Integer, 1)),
				)
			}

			it('drops the missing OIDs and still gets the rest of the batch', async () => {
				const oids = oidList(GET_BATCH_SIZE * 2)
				for (const oid of oids) instance.oidValues.set(oid, makeVarbind(oid, snmp.ObjectType.Integer, 0))
				const gone = [oids[3], oids[17], oids[30]]
				session.get.mockImplementation(agentWithout(gone))

				await instance.getOid(oids)

				expect(session.get).toHaveBeenCalledTimes(5)
				expect([...instance.oidValues.keys()]).toStrictEqual(oids.filter((oid) => !gone.includes(oid)))
				expect([...instance.oidValues.values()].every((v) => v.value === 1)).toBe(true)
			})

			it('makes no request for a batch whose only OID is missing', async () => {
				const [oid] = oidList(1)
				session.get.mockImplementation(agentWithout([oid]))

				await instance.getOid([oid])
				expect(session.get).toHaveBeenCalledTimes(1)
			})

			it('treats an error naming an OID outside the batch as a failure, not a retry', async () => {
				const error = noSuchName('1.3.6.1.9.9.9')
				session.get.mockImplementation((_oids: string[], cb: GetCb) => cb(error, []))

				await expect(instance.getOid(oidList(3))).rejects.toBe(error)
				expect(session.get).toHaveBeenCalledTimes(1)
			})

			it('treats an error naming no OID as a failure', async () => {
				const error = noSuchName()
				session.get.mockImplementation((_oids: string[], cb: GetCb) => cb(error, []))

				await expect(instance.getOid(oidList(3))).rejects.toBe(error)
				expect(session.get).toHaveBeenCalledTimes(1)
			})
		})

		it('stops at a timeout rather than waiting out every remaining batch', async () => {
			const timeout = namedError('RequestTimedOutError', 'Request timed out')
			session.get.mockImplementation((_oids: string[], cb: GetCb) => cb(timeout, []))

			await expect(instance.getOid(oidList(GET_BATCH_SIZE * 3))).rejects.toBe(timeout)
			expect(session.get).toHaveBeenCalledTimes(1)
		})

		it('throws the error itself when every OID fits in one request', async () => {
			const refused = namedError('RequestFailedError', 'NoSuchName')
			session.get.mockImplementation((_oids: string[], cb: GetCb) => cb(refused, []))

			await expect(instance.getOid(oidList(3))).rejects.toBe(refused)
		})

		it('lets an action request in between batches, not after the whole poll', async () => {
			const pending: GetCb[] = []
			session.get.mockImplementation((_oids: string[], cb: GetCb) => pending.push(cb))
			const poll = instance.getOid(oidList(GET_BATCH_SIZE * 3))
			await vi.waitFor(() => expect(pending).toHaveLength(1))

			const action = instance.getOid(['1.3.6.1.2.1.1.5.0'])
			pending.shift()!(null, [])
			await vi.waitFor(() => expect(pending).toHaveLength(1))
			expect(session.get.mock.calls[1][0]).toStrictEqual(['1.3.6.1.2.1.1.5.0'])

			while (pending.length > 0 || session.get.mock.calls.length < 4) {
				await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0))
				pending.shift()!(null, [])
			}
			await Promise.all([poll, action])
			expect(session.get).toHaveBeenCalledTimes(4)
		})

		it('sends no further batches once a config change clears the queue', async () => {
			const pending: GetCb[] = []
			session.get.mockImplementation((_oids: string[], cb: GetCb) => pending.push(cb))
			const poll = instance.getOid(oidList(GET_BATCH_SIZE * 3))
			await vi.waitFor(() => expect(pending).toHaveLength(1))

			// the batch already on the wire finishes, and the next is never queued
			;(instance as any).resetConnectionState()
			pending.shift()!(null, [])
			await expect(poll).rejects.toThrow()
			await new Promise((r) => setTimeout(r, 30))
			expect(session.get).toHaveBeenCalledTimes(1)
		})
	})
})

// ---------------------------------------------------------------------------
// walk
// ---------------------------------------------------------------------------

describe('walk', () => {
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>

	beforeEach(() => {
		instance = makeInstance()
		;(instance as any).config = BASE_CONFIG
		session = makeMockSession()
		;(instance as any).session = session
	})

	it('calls session.walk with the correct OID', async () => {
		session.walk.mockImplementation(
			(_oid: string, _feedCb: (varbinds: snmp.Varbind[]) => void, doneCb: (err: Error | null) => void) => doneCb(null),
		)
		await instance.walk('1.3.6.1')
		expect(session.walk).toHaveBeenCalledWith('1.3.6.1', expect.any(Function), expect.any(Function))
	})

	it('caches varbinds received during the walk', async () => {
		const varbind = makeVarbind('1.3.6.1.1', snmp.ObjectType.Integer, 3)
		session.walk.mockImplementation(
			(_oid: string, feedCb: (varbinds: snmp.Varbind[]) => void, doneCb: (err: Error | null) => void) => {
				feedCb([varbind])
				doneCb(null)
			},
		)
		await instance.walk('1.3.6.1')
		expect(instance.oidValues.has('1.3.6.1.1')).toBe(true)
	})

	it('rejects when passed an invalid OID', async () => {
		await expect(instance.walk('bad-oid')).rejects.toThrow(/Invalid OID/)
	})

	it('rejects when the session is null', async () => {
		;(instance as any).session = null
		await expect(instance.walk('1.3.6.1')).rejects.toThrow(/session not initialized/)
	})

	it('rejects when session.walk signals an error', async () => {
		session.walk.mockImplementation(
			(_oid: string, _feedCb: (varbinds: snmp.Varbind[]) => void, doneCb: (err: Error | null) => void) =>
				doneCb(new Error('walk failed')),
		)
		await expect(instance.walk('1.3.6.1')).rejects.toThrow('walk failed')
	})
})

// ---------------------------------------------------------------------------
// sendInform
// ---------------------------------------------------------------------------

describe('sendInform', () => {
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>

	beforeEach(() => {
		instance = makeInstance()
		session = makeMockSession()
		;(instance as any).session = session
	})

	it('calls session.inform with a numeric TrapType', async () => {
		session.inform.mockImplementation(
			(_type: snmp.TrapType, _varbinds: snmp.Varbind[], cb: (err: Error | null) => void) => cb(null),
		)
		await instance.sendInform(snmp.TrapType.ColdStart)
		expect(session.inform).toHaveBeenCalledWith(snmp.TrapType.ColdStart, [], expect.any(Function))
	})

	it('calls session.inform with a valid enterprise OID string', async () => {
		session.inform.mockImplementation((_oid: string, _varbinds: snmp.Varbind[], cb: (err: Error | null) => void) =>
			cb(null),
		)
		await instance.sendInform('1.3.6.1.4.1.999')
		expect(session.inform).toHaveBeenCalledWith('1.3.6.1.4.1.999', [], expect.any(Function))
	})

	it('rejects when the enterprise OID string is invalid', async () => {
		await expect(instance.sendInform('not-an-oid')).rejects.toThrow(/Invalid Enterprise OID/)
	})

	it('rejects when the session is null', async () => {
		;(instance as any).session = null
		await expect(instance.sendInform(snmp.TrapType.ColdStart)).rejects.toThrow(/session not init/)
	})

	it('rejects when session.inform returns an error', async () => {
		session.inform.mockImplementation(
			(_type: snmp.TrapType, _varbinds: snmp.Varbind[], cb: (err: Error | null) => void) =>
				cb(new Error('inform failed')),
		)
		await expect(instance.sendInform(snmp.TrapType.ColdStart)).rejects.toThrow('inform failed')
	})
})

// ---------------------------------------------------------------------------
// sendTrap
// ---------------------------------------------------------------------------

describe('sendTrap', () => {
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>

	beforeEach(() => {
		instance = makeInstance()
		session = makeMockSession()
		;(instance as any).session = session
	})

	it('calls session.trap with a numeric TrapType', async () => {
		session.trap.mockImplementation(
			(_type: snmp.TrapType, _varbinds: snmp.Varbind[], _agentAddr: string, cb: (err: Error | null) => void) =>
				cb(null),
		)
		await instance.sendTrap(snmp.TrapType.LinkUp)
		expect(session.trap).toHaveBeenCalledWith(snmp.TrapType.LinkUp, [], expect.any(String), expect.any(Function))
	})

	it('calls session.trap with a valid enterprise OID string', async () => {
		session.trap.mockImplementation(
			(_oid: string, _varbinds: snmp.Varbind[], _agentAddr: string, cb: (err: Error | null) => void) => cb(null),
		)
		await instance.sendTrap('1.3.6.1.4.1.999')
		expect(session.trap).toHaveBeenCalledWith('1.3.6.1.4.1.999', [], expect.any(String), expect.any(Function))
	})

	it('rejects when the enterprise OID string is invalid', async () => {
		await expect(instance.sendTrap('bad-oid')).rejects.toThrow(/Invalid Enterprise OID/)
	})

	it('rejects when the session is null', async () => {
		;(instance as any).session = null
		await expect(instance.sendTrap(snmp.TrapType.ColdStart)).rejects.toThrow(/session not init/)
	})

	it('rejects when session.trap returns an error', async () => {
		session.trap.mockImplementation(
			(_type: snmp.TrapType, _varbinds: snmp.Varbind[], _agentAddr: string, cb: (err: Error | null) => void) =>
				cb(new Error('trap failed')),
		)
		await expect(instance.sendTrap(snmp.TrapType.ColdStart)).rejects.toThrow('trap failed')
	})
})

// ---------------------------------------------------------------------------
// getOidsToPoll
// ---------------------------------------------------------------------------

describe('getOidsToPoll', () => {
	let instance: Generic_SNMP
	const oidsToPoll = (inst: Generic_SNMP): string[] => (inst as any).getOidsToPoll()

	beforeEach(() => {
		instance = makeInstance()
		;(instance as any).config = { ...BASE_CONFIG }
	})

	it('polls only the feedback watched OIDs when connection variables are off', () => {
		instance.oidValues.set('1.3.6.1.2.1.1.5.0', makeVarbind('1.3.6.1.2.1.1.5.0', snmp.ObjectType.Integer, 1))
		instance.oidTracker.addToPollGroup('1.3.6.1.2.1.1.3.0', 'feedback-1')
		expect(oidsToPoll(instance)).toStrictEqual(['1.3.6.1.2.1.1.3.0'])
	})

	it('polls every cached OID when connection variables are on', () => {
		;(instance as any).config.variables = true
		instance.oidValues.set('1.3.6.1.2.1.1.5.0', makeVarbind('1.3.6.1.2.1.1.5.0', snmp.ObjectType.Integer, 1))
		instance.oidValues.set('1.3.6.1.2.1.1.7.0', makeVarbind('1.3.6.1.2.1.1.7.0', snmp.ObjectType.Integer, 72))
		expect(oidsToPoll(instance).sort()).toStrictEqual(['1.3.6.1.2.1.1.5.0', '1.3.6.1.2.1.1.7.0'])
	})

	// A feedback can watch an OID that is not in oidValues: handleVarbind refuses to
	// cache NoSuchObject, NoSuchInstance and EndOfMibView, and an unreachable OID has
	// never been cached at all. Dropping it from the poll would strand the feedback.
	it('keeps polling a feedback watched OID that has never been cached', () => {
		;(instance as any).config.variables = true
		instance.oidValues.set('1.3.6.1.2.1.1.5.0', makeVarbind('1.3.6.1.2.1.1.5.0', snmp.ObjectType.Integer, 1))
		instance.oidTracker.addToPollGroup('1.3.6.1.2.1.1.3.0', 'feedback-1')
		expect(oidsToPoll(instance).sort()).toStrictEqual(['1.3.6.1.2.1.1.3.0', '1.3.6.1.2.1.1.5.0'])
	})

	it('does not request an OID twice when it is both cached and feedback watched', () => {
		;(instance as any).config.variables = true
		instance.oidValues.set('1.3.6.1.2.1.1.5.0', makeVarbind('1.3.6.1.2.1.1.5.0', snmp.ObjectType.Integer, 1))
		instance.oidTracker.addToPollGroup('1.3.6.1.2.1.1.5.0', 'feedback-1')
		expect(oidsToPoll(instance)).toStrictEqual(['1.3.6.1.2.1.1.5.0'])
	})
})

// ---------------------------------------------------------------------------
// connection variable definitions
// ---------------------------------------------------------------------------

describe('connection variable definitions', () => {
	let instance: Generic_SNMP
	const handle = (inst: Generic_SNMP, varbind: snmp.Varbind, index = 0) => (inst as any).handleVarbind(varbind, index)

	beforeEach(() => {
		vi.useFakeTimers()
		instance = makeInstance()
		;(instance as any).config = { ...BASE_CONFIG, variables: true }
		;(instance as any).secrets = BASE_SECRETS
	})

	afterEach(() => {
		;(instance as any).throttledFeedbackIdCheck.cancel()
		;(instance as any).debouncedUpdateDefinitions.cancel()
		;(instance as any).debouncedUpdateVariableDefinitions.cancel()
		vi.useRealTimers()
	})

	it('publishes definitions 500ms after a new OID is cached', async () => {
		handle(instance, makeVarbind('1.3.6.1.2.1.1.5.0', snmp.ObjectType.OctetString, Buffer.from('debian')))
		expect(instance.setVariableDefinitions).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(500)
		expect(instance.setVariableDefinitions).toHaveBeenCalledWith({
			'1.3.6.1.2.1.1.5.0': { name: '1.3.6.1.2.1.1.5.0' },
		})
	})

	// The whole point of the debounce: a walk feeds varbinds in one at a time
	it('publishes once for a burst of new OIDs rather than once per varbind', async () => {
		for (const oid of ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.3.0', '1.3.6.1.2.1.1.5.0']) {
			handle(instance, makeVarbind(oid, snmp.ObjectType.Integer, 1))
		}
		await vi.advanceTimersByTimeAsync(500)
		expect(instance.setVariableDefinitions).toHaveBeenCalledTimes(1)
		expect(instance.setVariableDefinitions).toHaveBeenCalledWith({
			'1.3.6.1.2.1.1.1.0': { name: '1.3.6.1.2.1.1.1.0' },
			'1.3.6.1.2.1.1.3.0': { name: '1.3.6.1.2.1.1.3.0' },
			'1.3.6.1.2.1.1.5.0': { name: '1.3.6.1.2.1.1.5.0' },
		})
	})

	it('does not redefine when a known OID is refreshed with a new value', async () => {
		handle(instance, makeVarbind('1.3.6.1.2.1.1.3.0', snmp.ObjectType.TimeTicks, 34172))
		await vi.advanceTimersByTimeAsync(500)
		;(instance.setVariableDefinitions as any).mockClear()

		handle(instance, makeVarbind('1.3.6.1.2.1.1.3.0', snmp.ObjectType.TimeTicks, 34272))
		await vi.advanceTimersByTimeAsync(500)
		expect(instance.setVariableDefinitions).not.toHaveBeenCalled()
	})

	it('schedules nothing when the option is off', async () => {
		;(instance as any).config.variables = false
		handle(instance, makeVarbind('1.3.6.1.2.1.1.5.0', snmp.ObjectType.Integer, 1))
		await vi.advanceTimersByTimeAsync(500)
		expect(instance.setVariableDefinitions).not.toHaveBeenCalled()
	})
})
// ---------------------------------------------------------------------------
// resetConnectionState, via configUpdated and destroy
// ---------------------------------------------------------------------------

describe('resetConnectionState', () => {
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>

	beforeEach(() => {
		vi.useFakeTimers()
		instance = makeInstance()
		;(instance as any).config = { ...BASE_CONFIG, variables: true }
		;(instance as any).secrets = BASE_SECRETS
		session = makeMockSession()
		;(instance as any).session = session
	})

	afterEach(() => {
		;(instance as any).throttledFeedbackIdCheck.cancel()
		;(instance as any).debouncedUpdateDefinitions.cancel()
		;(instance as any).debouncedUpdateVariableDefinitions.cancel()
		vi.useRealTimers()
	})

	/** Put the instance into a state where every resource the reset drops is live */
	const dirty = (inst: Generic_SNMP) => {
		inst.oidValues.set('1.3.6.1.2.1.1.5.0', makeVarbind('1.3.6.1.2.1.1.5.0', snmp.ObjectType.Integer, 1))
		;(inst as any).debouncedUpdateDefinitions()
		;(inst as any).debouncedUpdateVariableDefinitions()
		;(inst as any).feedbackIdsToCheck.add('feedback-1')
		;(inst as any).throttledFeedbackIdCheck()
		;(inst as any).pollTimer = setTimeout(() => {}, 60_000)
	}

	const reset = (inst: Generic_SNMP) => (inst as any).resetConnectionState()

	it('clears the OID cache', () => {
		dirty(instance)
		reset(instance)
		expect(instance.oidValues.size).toBe(0)
	})

	it('bumps the poll generation so in flight requests bail out', () => {
		const before = (instance as any).pollGeneration
		reset(instance)
		expect((instance as any).pollGeneration).toBe(before + 1)
	})

	it('clears the poll timer', () => {
		dirty(instance)
		reset(instance)
		expect((instance as any).pollTimer).toBeUndefined()
	})

	// A pending debounce firing after the reset would repopulate definitions from a
	// cache that belongs to the previous configuration
	it('cancels the pending definition updates so they cannot fire afterwards', async () => {
		dirty(instance)
		reset(instance)
		;(instance.setVariableDefinitions as any).mockClear()
		;(instance.setActionDefinitions as any).mockClear()

		await vi.advanceTimersByTimeAsync(1000)
		expect(instance.setVariableDefinitions).not.toHaveBeenCalled()
		expect(instance.setActionDefinitions).not.toHaveBeenCalled()
	})

	it('cancels the pending feedback check', async () => {
		dirty(instance)
		reset(instance)
		;(instance.checkFeedbacksById as any).mockClear()

		await vi.advanceTimersByTimeAsync(1000)
		expect(instance.checkFeedbacksById).not.toHaveBeenCalled()
	})

	it('closes the trap listener', () => {
		const receiver = { close: vi.fn() }
		;(instance as any).receiver = receiver
		reset(instance)
		expect(receiver.close).toHaveBeenCalled()
		expect((instance as any).receiver).toBeNull()
	})

	it('leaves the SNMP session alone, configUpdated reconnects with it replaced', () => {
		reset(instance)
		expect(session.close).not.toHaveBeenCalled()
		expect((instance as any).session).toBe(session)
	})

	it('destroy closes the SNMP session as well', async () => {
		await instance.destroy()
		expect(session.close).toHaveBeenCalled()
		expect((instance as any).session).toBeNull()
	})

	it('destroy drops the cache', async () => {
		dirty(instance)
		await instance.destroy()
		expect(instance.oidValues.size).toBe(0)
	})
})

// ---------------------------------------------------------------------------
// AbortSignal
// ---------------------------------------------------------------------------

describe('abort signal', () => {
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>
	let aborted: AbortSignal

	beforeEach(() => {
		instance = makeInstance()
		;(instance as any).config = { ...BASE_CONFIG }
		session = makeMockSession()
		;(instance as any).session = session
		const controller = new AbortController()
		controller.abort()
		aborted = controller.signal
	})

	// p-queue rejects an aborted entry with a DOMException named AbortError and never
	// runs the task, so the SNMP session is never touched
	it('getOid rejects and never reaches the session', async () => {
		await expect(instance.getOid(['1.3.6.1.2.1.1.5.0'], aborted)).rejects.toThrow(/aborted/i)
		expect(session.get).not.toHaveBeenCalled()
	})

	it('setOid rejects and never reaches the session', async () => {
		await expect(instance.setOid('1.3.6.1.2.1.1.5.0', snmp.ObjectType.Integer, 1, aborted)).rejects.toThrow(/aborted/i)
		expect(session.set).not.toHaveBeenCalled()
	})

	it('walk rejects and never reaches the session', async () => {
		await expect(instance.walk('1.3.6.1.2.1.1', aborted)).rejects.toThrow(/aborted/i)
		expect(session.walk).not.toHaveBeenCalled()
	})

	it('sendTrap rejects and never reaches the session', async () => {
		await expect(instance.sendTrap(snmp.TrapType.ColdStart, [], aborted)).rejects.toThrow(/aborted/i)
		expect(session.trap).not.toHaveBeenCalled()
	})

	it('sendInform rejects and never reaches the session', async () => {
		await expect(instance.sendInform(snmp.TrapType.ColdStart, [], aborted)).rejects.toThrow(/aborted/i)
		expect(session.inform).not.toHaveBeenCalled()
	})

	it('rejects with an AbortError rather than an SNMP error', async () => {
		await expect(instance.getOid(['1.3.6.1.2.1.1.5.0'], aborted)).rejects.toMatchObject({ name: 'AbortError' })
	})

	// Without a signal the queue entry must still run, the parameter is optional
	it('runs normally when no signal is passed', async () => {
		session.get.mockImplementation((_oids: string[], cb: (e: Error | null, v: snmp.Varbind[]) => void) => cb(null, []))
		await instance.getOid(['1.3.6.1.2.1.1.5.0'])
		expect(session.get).toHaveBeenCalledWith(['1.3.6.1.2.1.1.5.0'], expect.any(Function))
	})

	// getOid filters invalid OIDs before queueing, so an all invalid call returns early
	it('getOid returns without queueing when every OID is invalid', async () => {
		await expect(instance.getOid(['not-an-oid'], aborted)).resolves.toBeUndefined()
		expect(session.get).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// connection variable values
// ---------------------------------------------------------------------------

describe('connection variable values', () => {
	let instance: Generic_SNMP
	const handle = (inst: Generic_SNMP, varbind: snmp.Varbind, index = 0) => (inst as any).handleVarbind(varbind, index)
	const sysName = (value: string) => makeVarbind('1.3.6.1.2.1.1.5.0', snmp.ObjectType.OctetString, Buffer.from(value))

	beforeEach(() => {
		vi.useFakeTimers()
		instance = makeInstance()
		;(instance as any).config = { ...BASE_CONFIG, variables: true, interval: 0 }
		;(instance as any).secrets = BASE_SECRETS
	})

	afterEach(() => {
		;(instance as any).throttledFeedbackIdCheck.cancel()
		;(instance as any).throttledUpdateVariableValues.cancel()
		;(instance as any).debouncedUpdateDefinitions.cancel()
		;(instance as any).debouncedUpdateVariableDefinitions.cancel()
		vi.useRealTimers()
	})

	it('publishes the value of a newly cached OID', async () => {
		handle(instance, sysName('debian'))
		await vi.advanceTimersByTimeAsync(30)
		expect(instance.setVariableValues).toHaveBeenCalledWith({ '1.3.6.1.2.1.1.5.0': 'debian' })
	})

	// The gap this closes: a trap carrying a new value for an OID already in the cache
	// used to leave the variable stale until the next poll
	it('republishes an OID that was already cached, not just new ones', async () => {
		handle(instance, sysName('debian'))
		await vi.advanceTimersByTimeAsync(30)
		;(instance.setVariableValues as any).mockClear()

		handle(instance, sysName('renamed'))
		await vi.advanceTimersByTimeAsync(30)
		expect(instance.setVariableValues).toHaveBeenCalledWith({ '1.3.6.1.2.1.1.5.0': 'renamed' })
	})

	// interval 0 means polling is off, so the varbind path is the only way a value moves
	it('updates with polling turned off', async () => {
		expect((instance as any).config.interval).toBe(0)
		handle(instance, sysName('debian'))
		await vi.advanceTimersByTimeAsync(30)
		expect(instance.setVariableValues).toHaveBeenCalledWith({ '1.3.6.1.2.1.1.5.0': 'debian' })
	})

	it('publishes only the OIDs that changed, not the whole cache', async () => {
		instance.oidValues.set('1.3.6.1.2.1.1.1.0', makeVarbind('1.3.6.1.2.1.1.1.0', snmp.ObjectType.Integer, 1))
		instance.oidValues.set('1.3.6.1.2.1.1.3.0', makeVarbind('1.3.6.1.2.1.1.3.0', snmp.ObjectType.TimeTicks, 1))

		handle(instance, sysName('debian'))
		await vi.advanceTimersByTimeAsync(30)
		expect(instance.setVariableValues).toHaveBeenCalledWith({ '1.3.6.1.2.1.1.5.0': 'debian' })
	})

	it('coalesces a burst of varbinds into one publish', async () => {
		handle(instance, makeVarbind('1.3.6.1.2.1.1.1.0', snmp.ObjectType.Integer, 1))
		handle(instance, makeVarbind('1.3.6.1.2.1.1.3.0', snmp.ObjectType.TimeTicks, 34172))
		handle(instance, sysName('debian'))
		await vi.advanceTimersByTimeAsync(30)

		expect(instance.setVariableValues).toHaveBeenCalledTimes(1)
		expect(instance.setVariableValues).toHaveBeenCalledWith({
			'1.3.6.1.2.1.1.1.0': 1,
			'1.3.6.1.2.1.1.3.0': 34172,
			'1.3.6.1.2.1.1.5.0': 'debian',
		})
	})

	it('publishes nothing when the option is off', async () => {
		;(instance as any).config.variables = false
		handle(instance, sysName('debian'))
		await vi.advanceTimersByTimeAsync(30)
		expect(instance.setVariableValues).not.toHaveBeenCalled()
	})

	// A pending publish that fired after a reset would write values for a cache that
	// has since been cleared
	it('drops a pending publish on reset', async () => {
		handle(instance, sysName('debian'))
		;(instance as any).resetConnectionState()
		;(instance.setVariableValues as any).mockClear()

		await vi.advanceTimersByTimeAsync(30)
		expect(instance.setVariableValues).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// pollOids logging across a reset
// ---------------------------------------------------------------------------

describe('pollOids logging', () => {
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>

	beforeEach(() => {
		instance = makeInstance()
		;(instance as any).config = { ...BASE_CONFIG, interval: 0 }
		;(instance as any).secrets = BASE_SECRETS
		session = makeMockSession()
		;(instance as any).session = session
		instance.oidTracker.addToPollGroup('1.3.6.1.2.1.1.5.0', 'feedback-1')
	})

	// p-queue 10 rejects the tasks clear() removes, where 9.x left their promises
	// unsettled. Without the generation guard a config change mid-poll logs
	// "Poll failed: The queue was cleared", which reads as a device fault.
	it('does not warn when a reset clears the queue mid-poll', async () => {
		// occupy the queue's single slot so the poll's own request stays waiting
		const blocker = (instance as any).snmpQueue.add(async () => new Promise(() => {}))
		blocker.catch(() => {})

		const poll = (instance as any).pollOids()
		await new Promise((r) => setImmediate(r))
		;(instance as any).resetConnectionState()
		await poll

		expect(session.get).not.toHaveBeenCalled()
		const warnings = (instance.log as any).mock.calls.filter(
			(c: unknown[]) => c[0] === 'warn' && String(c[1]).includes('Poll failed'),
		)
		expect(warnings).toStrictEqual([])
	})

	it('still warns when a poll genuinely fails', async () => {
		session.get.mockImplementation((_oids: string[], cb: (e: Error | null) => void) => cb(new Error('timeout')))
		await (instance as any).pollOids()

		const warnings = (instance.log as any).mock.calls.filter(
			(c: unknown[]) => c[0] === 'warn' && String(c[1]).includes('Poll failed'),
		)
		expect(warnings).toHaveLength(1)
		expect(String(warnings[0][1])).toContain('timeout')
	})
})

// ---------------------------------------------------------------------------
// init and configUpdated do not wait for the walk
// ---------------------------------------------------------------------------

// Companion gives init 10s over IPC and treats a late reply as a failed init,
// stopping the process. v3.2.1 awaited the walk in init, so an agent that did not
// answer the walk (5s x 2 tries) restarted the connection every minute:
//   Walking 1.3.6.1.4.1.26560...
//   System: Failed to init: Error: Call timed out
//   Walk failed - Request timed out
//   System: ** Process stopped **
describe('init and configUpdated do not wait for the walk', () => {
	const WALK_OID = '1.3.6.1.4.1.26560'
	const POLL_OID = '1.3.6.1.2.1.1.5.0'
	let instance: Generic_SNMP
	let session: ReturnType<typeof makeMockSession>
	let finishWalk: ((error: Error | null) => void) | undefined

	beforeEach(() => {
		finishWalk = undefined
		session = makeMockSession()
		// never answers until the test says so, like an agent timing out
		session.walk.mockImplementation((_oid: string, _feedCb: unknown, doneCb: (error: Error | null) => void) => {
			finishWalk = doneCb
		})
		session.get.mockImplementation((_oids: string[], cb: (e: Error | null, v: snmp.Varbind[]) => void) => cb(null, []))
		vi.spyOn(snmp, 'createSession').mockReturnValue(session as unknown as snmp.Session)
		instance = makeInstance()
		instance.oidTracker.addToPollGroup(POLL_OID, 'feedback-1')
	})

	afterEach(async () => {
		await instance.destroy()
		vi.restoreAllMocks()
	})

	/** Resolves to 'resolved' if the call settles before the walk is answered */
	async function settlesWhileWalking(call: Promise<void>): Promise<string> {
		const result = await Promise.race([
			call.then(() => 'resolved'),
			vi
				.waitFor(() => expect(finishWalk).toBeDefined())
				.then(async () => new Promise<string>((r) => setTimeout(() => r('still waiting'), 50))),
		])
		await vi.waitFor(() =>
			expect(session.walk).toHaveBeenCalledWith(WALK_OID, expect.any(Function), expect.any(Function)),
		)
		return result
	}

	it('init resolves while the walk is still waiting on the agent', async () => {
		const result = await settlesWhileWalking(
			instance.init({ ...BASE_CONFIG, walk: WALK_OID, interval: 1 } as any, true, BASE_SECRETS),
		)
		expect(result).toBe('resolved')
	})

	it('configUpdated resolves while the walk is still waiting on the agent', async () => {
		await instance.init({ ...BASE_CONFIG } as any, true, BASE_SECRETS)
		const result = await settlesWhileWalking(
			instance.configUpdated({ ...BASE_CONFIG, walk: WALK_OID, interval: 1 } as any, BASE_SECRETS),
		)
		expect(result).toBe('resolved')
	})

	it('starts polling only once the walk has finished', async () => {
		await instance.init({ ...BASE_CONFIG, walk: WALK_OID, interval: 1 } as any, true, BASE_SECRETS)
		await vi.waitFor(() => expect(finishWalk).toBeDefined())
		expect(session.get).not.toHaveBeenCalled()

		finishWalk!(null)
		await vi.waitFor(() => expect(session.get).toHaveBeenCalledWith([POLL_OID], expect.any(Function)))
	})

	it('still logs a walk that fails after init has returned', async () => {
		await instance.init({ ...BASE_CONFIG, walk: WALK_OID } as any, true, BASE_SECRETS)
		await vi.waitFor(() => expect(finishWalk).toBeDefined())

		finishWalk!(new Error('Request timed out'))
		await vi.waitFor(() => expect(instance.log).toHaveBeenCalledWith('warn', 'Walk failed - Request timed out'))
	})
})

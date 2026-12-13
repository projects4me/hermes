/**
 * Wires the collab server's Hocuspocus hooks to the authenticator and the
 * content store. Hocuspocus holds the Yjs documents and awareness in memory
 * and syncs them between clients (D-022).
 */
const { Hocuspocus } = require('@hocuspocus/server');
const { createGaiaClient } = require('./gaia-client');
const { createAuthenticator } = require('./authenticator');
const { ContentStore } = require('./content-store');
const { RenderScheduler } = require('./render-scheduler');
const { SavePolicy } = require('./save-policy');
const { SaveHealth } = require('./save-health');
const { SaveRetry } = require('./save-retry');
const { VersionStore } = require('./version-store');
const { VersionScheduler } = require('./version-scheduler');
const { AccessRecheck } = require('./access-recheck');
const { UpdateLimits } = require('./update-limits');
const { SchemaGate } = require('./schema-gate');
const { StatelessRouter } = require('./stateless-router');
const { createNameVersionHandler } = require('./handlers/name-version');
const { createRestoreHandler } = require('./handlers/restore');
const { createDecisionReasonHandler } = require('./handlers/decision-reason');
const { DecisionRecorder } = require('./intents/decision-recorder');
const { DecisionReporter } = require('./intents/decision-reporter');
const { RecentRejections } = require('./intents/recent-rejections');
const { RESTORE_ORIGIN } = require('./fragment-restore');
const { CLOSE_EVENTS, schemaMessage } = require('./client-messages');
const { createRoutes } = require('./http/routes');
const { DEFAULT_MAX_WRITE_BYTES } = require('./content-write/write-request');
const { ContentWriter } = require('./content-write/content-writer');
const { isOriginAllowed, refuseUpgrade } = require('./origin-policy');
const { documentNameOf } = require('./access');
const { DEFAULT_AGENT_LIMITS, DEFAULT_HELLO_TIMEOUT_MS, readyLimits } = require('./intents/agent-limits');
const { createHelloCheck, createObserveCheck } = require('./intents/hello-check');
const { SessionRegistry } = require('./intents/session-registry');
const { SessionOpener } = require('./intents/session-opener');
const { IntentEndpoint, isIntentsRequest } = require('./intents/intent-endpoint');
const { createStopHandler } = require('./intents/handlers/stop');
const { createReadOnlyHandlers } = require('./intents/handlers/read-only');
const { createProposeHandler } = require('./intents/handlers/propose');
const { createNoteHandler } = require('./intents/handlers/note');
const { createLeaseHandler, createLeaseReleaseHandler } = require('./intents/handlers/lease');
const {
	createStreamStartHandler, createStreamUpdateHandler, createStreamEndHandler, createStreamCancelHandler
} = require('./intents/handlers/stream');
const { LeaseBook } = require('./intents/lease-book');
const { SessionWork } = require('./intents/session-work');
const { watchNoteOrphans } = require('./intents/note-orphans');
const { watchBlockAuthors } = require('./intents/block-authors');
const { guardOwnerOnly } = require('./intents/owner-only-guard');
const { isAgentOrigin } = require('./intents/feed-origin');
const { buildDocView } = require('./intents/doc-view');
const { createWatchAccess } = require('./intents/watch-access');
const { WatchHub } = require('./intents/watch-hub');
const { WatchOpener } = require('./intents/watch-opener');
const { createCollabCounters } = require('./telemetry/collab-counters');

const DEFAULT_TIMINGS = {
	debounceMs: 2000,
	maxDebounceMs: 10000,
	renderIdleMs: 30000,
	connectionTimeoutMs: 30000,
	finalSaveRetryMs: [1000, 5000],
	saveRetryMs: [1000, 2000, 5000, 10000, 30000],
	unsavedAfterMs: 120000,
	versionIdleMs: 300000,
	helloTimeoutMs: DEFAULT_HELLO_TIMEOUT_MS
};

/**
 * Stops later hooks and Hocuspocus' default handling of a request or an
 * upgrade the hook has answered: Hocuspocus ignores a rejection without an
 * error.
 *
 * @method handled
 * @returns {Promise<never>}
 * @private
 */
function handled() {
	return Promise.reject();
}

/**
 * This function creates the collab server (not listening yet).
 *
 * @method createCollabServer
 * @param {Object} options
 * @param {String} options.gaiaUrl Gaia origin without a trailing slash
 * @param {Number} [options.port] Port to listen on
 * @param {String} [options.address] Address to listen on (Hocuspocus' default: every interface)
 * @param {String} options.secret Shared secret of the internal routes (D-023)
 * @param {String[]} [options.allowedOrigins] Browser origins allowed to connect; empty allows all
 * @param {Object} [options.limits] `maxUpdateBytes`, `maxUpdatesPerSecond`, `maxWriteBytes` (API content writes)
 * @param {Object} [options.timings] `debounceMs`, `maxDebounceMs`, `renderIdleMs`, `connectionTimeoutMs`,
 *   `finalSaveRetryMs` (waits before each retry of the save made before a doc is unloaded),
 *   `saveRetryMs` (back-off of a failed save and of a failed auto version), `unsavedAfterMs` (failing time
 *   before clients are told), `versionIdleMs` (quiet time before an auto version), `helloTimeoutMs` (time an
 *   agent has to send `hello` on `/intents`)
 * @param {Object} [options.agentLimits] Agent session limits (contract §1.10), as DEFAULT_AGENT_LIMITS
 * @param {Object} [options.logger] logger with info, warn and error
 * @param {Object} [options.counters] Telemetry counters, from createCollabCounters
 * @returns {Hocuspocus}
 * @public
 */
function createCollabServer({ gaiaUrl, port, address, secret, allowedOrigins = [], limits = {}, timings = {}, agentLimits = {}, logger = console, counters = createCollabCounters() }) {
	const {
		debounceMs, maxDebounceMs, renderIdleMs, connectionTimeoutMs, finalSaveRetryMs, saveRetryMs, unsavedAfterMs,
		versionIdleMs, helloTimeoutMs
	} = { ...DEFAULT_TIMINGS, ...timings };
	const agent = { ...DEFAULT_AGENT_LIMITS, ...agentLimits };
	const gaia = createGaiaClient({ gaiaUrl });
	const authenticate = createAuthenticator({ gaia });
	const store = new ContentStore({ gaia, logger });
	const updateLimits = new UpdateLimits(limits);
	const schemas = new SchemaGate({ logger });

	// Set below; the callbacks only run once the server is up.
	let server;
	const findDocument = (documentName) => server.documents.get(documentName);
	// A document object Hocuspocus has unloaded is never rendered or saved again.
	const isLoaded = (documentName, document) => findDocument(documentName) === document;
	const recheck = new AccessRecheck({ authenticate, findDocument, store, logger });
	const broadcast = (documentName, message) => findDocument(documentName)?.broadcastStateless(message);
	const health = new SaveHealth({ unsavedAfterMs, notify: broadcast });
	const retry = new SaveRetry({ retryMs: saveRetryMs });
	const saves = new SavePolicy({ store, finalSaveRetryMs, retry, health, logger, counters });
	const versionStore = new VersionStore({ gaia, targets: store });
	const isLocked = (documentName) => store.isLocked(documentName);
	const versions = new VersionScheduler({
		versions: versionStore,
		isLocked,
		idleMs: versionIdleMs,
		retry: new SaveRetry({ retryMs: saveRetryMs }),
		restoreRetry: new SaveRetry({ retryMs: saveRetryMs }),
		logger
	});
	const tokenOf = (connection) => connection.context?.token;
	// Outcomes of agents' suggestions (contract §2.3): to the agent session, to Gaia, and a person's reason.
	const decisions = new DecisionReporter({
		recorder: new DecisionRecorder({ gaia, targets: store, logger }),
		rejections: new RecentRejections()
	});

	const stateless = new StatelessRouter({
		logger,
		handlers: {
			'version.name': createNameVersionHandler({
				versions: versionStore,
				isLocked,
				tokenOf,
				logger
			}),
			restore: createRestoreHandler({
				gaia,
				versions: versionStore,
				scheduler: versions,
				isLocked,
				docIdOf: (documentName) => store.versionTarget(documentName)?.docId,
				tokenOf,
				logger
			}),
			'decision.reason': createDecisionReasonHandler({ decisions, logger })
		}
	});

	// Agent sessions on /intents (contract §1): a per-type handler table, so later messages add a handler only.
	const agentSessions = new SessionRegistry({ sessionsPerDoc: agent.sessionsPerDoc });
	const hasConnectedWriter = (documentName) => store.hasConnectedWriter(documentName);
	const leases = new LeaseBook();
	const writes = { view: buildDocView, hasConnectedWriter, leases, limits: agent };
	const checkHello = createHelloCheck({ gaia });
	// Observe sessions (contract §1.12): the feed without a request, on docs in a proactive AI mode.
	const checkObserve = createObserveCheck({ gaia });
	const checkAccess = (credentials) => (credentials.observe ? checkObserve(credentials) : checkHello(credentials));
	const agentHandlers = new Map(Object.entries({
		stop: createStopHandler(),
		propose: createProposeHandler(writes),
		note: createNoteHandler(writes),
		lease: createLeaseHandler(writes),
		'lease.release': createLeaseReleaseHandler(),
		'stream.start': createStreamStartHandler(writes),
		'stream.update': createStreamUpdateHandler(),
		'stream.end': createStreamEndHandler(),
		'stream.cancel': createStreamCancelHandler()
	}));
	// Watches on /intents (contract §1.11): activity of the loaded docs in a proactive AI mode, no writes.
	const watchAccess = createWatchAccess({ gaia });
	const watches = new WatchHub({
		readDoc: watchAccess.readDoc,
		findDocument,
		loadedNames: () => server.documents.keys(),
		view: buildDocView,
		intervalMs: agent.activityIntervalMs,
		logger
	});
	const watchOpener = new WatchOpener({
		checkToken: watchAccess.checkToken,
		hub: watches,
		maxWatches: agent.watchSessions,
		activityIntervalMs: agent.activityIntervalMs,
		maxFrameBytes: agent.maxFrameBytes,
		messagesPerSecond: agent.messagesPerSecond,
		logger
	});
	const intents = new IntentEndpoint({
		onWatch: (socket, message) => watchOpener.open(socket, message),
		checkAccess,
		messagesPerSecond: agent.messagesPerSecond,
		opener: new SessionOpener({
			checkHello,
			checkObserve,
			registry: agentSessions,
			findDocument,
			hasConnectedWriter,
			versions: versionStore,
			logger
		}),
		registry: agentSessions,
		handlers: agentHandlers,
		observeHandlers: createReadOnlyHandlers(agentHandlers),
		decisions,
		createWork: ({ record, document, send }) => new SessionWork({ record, document, leases, limits: agent, send, logger }),
		view: buildDocView,
		limits: readyLimits(agent),
		feed: { intervalMs: agent.feedIntervalMs, bufferBytes: agent.feedBufferBytes },
		maxFrameBytes: agent.maxFrameBytes,
		helloTimeoutMs,
		logger
	});

	// Streams end, and the sessions stay read-only, while no person with write access is connected.
	const pauseAgentWrites = (documentName) => {
		if (!hasConnectedWriter(documentName)) {
			intents.pauseWrites(documentName);
		}
	};

	// API clients' content writes (D-041): through a direct connection, which loads the doc when nobody has it open.
	const contentWriter = new ContentWriter({
		authenticate,
		openDocument: (documentName, context) => server.openDirectConnection(documentName, context),
		isRefused: (documentName) => schemas.isRefused(documentName),
		isLocked,
		writers: store,
		versions: versionStore,
		logger
	});

	const routes = createRoutes({
		secret,
		contentWriter,
		maxWriteBytes: limits.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES,
		onAccessChange: (docId, reason) => {
			const documentName = documentNameOf(docId);
			recheck.recheck(documentName, reason)
				.catch((error) => {
					logger.error(`collab: ${documentName} access not re-checked (${error.message})`);
				})
				.then(() => intents.recheck(documentName, reason))
				.catch((error) => {
					logger.error(`collab: ${documentName} agent access not re-checked (${error.message})`);
				})
				.then(() => pauseAgentWrites(documentName));
			// Apart from the sessions' re-check, so a failure there does not keep the watches' modes old.
			watches.recheck(documentName, reason).catch((error) => {
				logger.error(`collab: ${documentName} watches not re-checked (${error.message})`);
			});
		}
	});

	const renders = new RenderScheduler({
		idleMs: renderIdleMs,
		onIdle: (documentName, document) => {
			if (isLoaded(documentName, document)) {
				return saves.trySave(documentName, document, true);
			}
			return undefined;
		}
	});

	// Saves a migrated doc once, with the token of the first writer to open it.
	const saveMigration = async (documentName, document, socketId, { canWrite, token }) => {
		if (canWrite && schemas.takeUnsaved(documentName)) {
			store.addWriter(documentName, socketId, token);
			if (!(await saves.trySave(documentName, document, false))) {
				// The next writer to join saves it again.
				schemas.keepUnsaved(documentName);
			}
		}
	};

	// One extension holds every hook: Hocuspocus 2 runs beforeUnloadDocument
	// only from extensions, not from the server configuration.
	const hooks = {
		async onRequest({ request, response }) {
			if (await routes(request, response)) {
				return handled();
			}
		},

		async onUpgrade({ request, socket, head, instance }) {
			if (isIntentsRequest(request)) {
				intents.upgrade(request, socket, head, instance.server.webSocketServer);
				return handled();
			}
			if (!isOriginAllowed(allowedOrigins, request.headers.origin)) {
				refuseUpgrade(socket);
				return handled();
			}
		},

		async beforeHandleMessage({ documentName, connection, update }) {
			counters.syncMessages += 1;
			// A doc written by a newer schema is never synced, in either direction.
			const closeEvent = schemas.isRefused(documentName) ? CLOSE_EVENTS.schemaTooNew : updateLimits.check(connection, update);
			if (closeEvent) {
				counters.syncErrors += 1;
				logger.error(`collab: ${documentName} connection closed (${closeEvent.reason})`);
				// Hocuspocus closes the connection with the code and reason of what is thrown.
				throw { ...closeEvent };
			}
		},

		onStateless({ documentName, document, connection, payload }) {
			// Not awaited: a slow Gaia must not hold up this connection's sync messages; route never rejects.
			stateless.route({ documentName, document, connection, payload });
		},

		async onAuthenticate({ token, documentName, connection }) {
			const access = await authenticate({ token, documentName });
			connection.readOnly = !access.canWrite;
			return { ...access, token };
		},

		async onLoadDocument({ documentName, document, context, socketId }) {
			store.open(documentName, context);
			let outcome;
			try {
				const state = await store.load(documentName, context.token);
				outcome = schemas.load(documentName, document, state);
			} catch (error) {
				// A doc that failed to load may never be unloaded, so nothing of it is kept.
				store.forget(documentName);
				schemas.forget(documentName);
				throw error;
			}
			if (outcome === 'too_new') {
				// Nothing of it is applied or saved; its clients are closed as they connect.
				store.forget(documentName);
				return;
			}
			versions.open(documentName, document);
			watchNoteOrphans(document);
			watchBlockAuthors(document);
			guardOwnerOnly(document, logger);
			await saveMigration(documentName, document, socketId, context);
			// Not awaited: the watches read the doc from Gaia without holding up its load.
			watches.loaded(documentName).catch((error) => {
				logger.error(`collab: ${documentName} not read for the watches (${error.message})`);
			});
		},

		async connected({ documentName, socketId, context, connectionInstance }) {
			if (schemas.isRefused(documentName)) {
				connectionInstance.close({ ...CLOSE_EVENTS.schemaTooNew });
				return;
			}
			store.register(documentName, context);
			connectionInstance.sendStateless(schemaMessage());
			if (context.canWrite) {
				store.addWriter(documentName, socketId, context.token);
			}
			const unsaved = health.pendingMessage(documentName);
			if (unsaved) {
				connectionInstance.sendStateless(unsaved);
			}
			// A migration a reader loaded is saved once a writer joins.
			await saveMigration(documentName, connectionInstance.document, socketId, context);
		},

		async onChange({ documentName, document, socketId, transactionOrigin }) {
			// A restore or an agent's write is a change like a client's: Hocuspocus saves it, and it is rendered
			// when the doc goes idle.
			if (!isLoaded(documentName, document)) {
				return;
			}
			if (socketId || transactionOrigin === RESTORE_ORIGIN || isAgentOrigin(transactionOrigin)) {
				renders.changed(documentName, document);
				versions.changed(documentName, document);
			}
		},

		async onStoreDocument({ documentName, document }) {
			if (schemas.isRefused(documentName)) {
				return;
			}
			await saves.trySave(documentName, document, false);
		},

		async onDisconnect({ documentName, socketId, document }) {
			store.leave(documentName, socketId);
			pauseAgentWrites(documentName);
			if (document && document.getConnectionsCount() === 0 && !schemas.isRefused(documentName)) {
				// Not awaited, so the unload is not held up; the version before unload queues behind it.
				versions.lastLeft(documentName, document).catch((error) => {
					logger.error(`collab: ${documentName} auto version not saved (${error.message})`);
				});
			}
		},

		async beforeUnloadDocument({ instance, documentName }) {
			const document = instance.documents.get(documentName);
			if (!document || document.isLoading || schemas.isRefused(documentName) || !store.has(documentName)) {
				return;
			}
			renders.cancel(documentName);
			await saves.saveBeforeUnload(documentName, document);
			await versions.beforeUnload(documentName, document);
		},

		async onDestroy() {
			// Watches first: their sockets are still open, so they get `stopped`.
			watches.closeAll();
			intents.closeAll();
		},

		async afterUnloadDocument({ instance, documentName }) {
			// The sessions read and write the document they opened on, so they end with it.
			intents.unloaded(documentName, instance.documents.get(documentName));
			watches.unloaded(documentName);
			if (instance.documents.has(documentName)) {
				return;
			}
			renders.cancel(documentName);
			saves.forget(documentName);
			versions.forget(documentName);
			store.forget(documentName);
			schemas.forget(documentName);
		}
	};

	server = new Hocuspocus({
		port,
		...(address ? { address } : {}),
		quiet: true,
		timeout: connectionTimeoutMs,
		debounce: debounceMs,
		maxDebounce: maxDebounceMs,
		unloadImmediately: true,
		stopOnSignals: false,
		extensions: [hooks]
	});
	// Exposed so the lock state can be read (and asserted) from outside.
	server.contentStore = store;
	return server;
}

module.exports = { createCollabServer, DEFAULT_TIMINGS };

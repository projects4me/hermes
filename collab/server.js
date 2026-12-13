/**
 * Collab server process entry (D-022). Loads config and starts the
 * Hocuspocus server that holds Docs' Yjs documents and saves them to Gaia.
 */
const { loadConfig } = require('./src/config');
const { createCollabServer } = require('./src/collab-server');
const { createJsonLogger } = require('./src/telemetry/json-logger');
const { createCollabCounters } = require('./src/telemetry/collab-counters');
const { startMetricsExporter } = require('./src/telemetry/metrics-exporter');
const { registerCollabInstruments } = require('./src/telemetry/collab-instruments');

const logger = createJsonLogger({ service: 'collab' });
const config = loadConfig();
const counters = createCollabCounters();
const server = createCollabServer({ ...config, logger, counters });

let metrics = null;
try {
	metrics = startMetricsExporter(config.telemetry, (meter) => registerCollabInstruments(meter, {
		counters,
		connectedClients: () => server.getConnectionsCount(),
		openDocuments: () => server.getDocumentsCount()
	}));
} catch (error) {
	// Telemetry never takes the collab server down.
	logger.error('collab metrics export failed to start', error);
}

// ws drops frames far over the update limit before buffering them; the
// limit itself is checked per message (D-023).
server.listen(config.port, null, { maxPayload: config.limits.maxUpdateBytes * 2 }).then(() => {
	logger.info(`collab: listening on port ${config.port}`, { gaiaUrl: config.gaiaUrl });
	if (config.allowedOrigins.length === 0) {
		logger.warn('collab: COLLAB_ALLOWED_ORIGINS is empty, every browser origin may connect');
	}
	if (!metrics) {
		logger.info('collab: metrics export is off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)');
	}
}).catch((error) => {
	logger.error(`collab: could not listen on port ${config.port}`, error);
	process.exit(1);
});

// A failure Hocuspocus does not handle must not take every open doc with it.
process.on('unhandledRejection', (error) => {
	logger.error('collab: unhandled rejection', error);
});

// Leave time for the final saves (D-022): one Gaia call per writer, with retries.
for (const signal of ['SIGTERM', 'SIGINT']) {
	process.once(signal, () => {
		// Flush metrics after the final saves, so their counts are exported too.
		const flush = () => (metrics ? metrics.shutdown().catch(() => {}) : undefined);
		server.destroy().catch(() => {}).then(flush).finally(() => process.exit(0));
		setTimeout(() => process.exit(0), 30000).unref();
	});
}

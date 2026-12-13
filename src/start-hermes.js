const { createHermesApp } = require('./app');
const { createServiceIdentity } = require('./auth/identity-factory');
const { createScheduleTicker } = require('./schedules/ticker-factory');
const { createClockHeartbeat } = require('./clock/heartbeat-factory');
const { createJsonLogger } = require('./telemetry/json-logger');
const { startMetricsExporter } = require('./telemetry/metrics-exporter');
const { registerRelayInstruments } = require('./telemetry/relay-instruments');

/**
 * This function composes Hermes the way the process entry runs it: the app,
 * plus the service identity (D-019) started in the background once the
 * server listens. The identity never gates the relay (/publish, /health);
 * its token is what socket handshakes are introspected with (D-002). With
 * the identity, Hermes also ticks Gaia's named schedules (D-031) unless
 * `HERMES_SCHEDULES=off`, and sends the clock heartbeat to its subscribers
 * (D-043) unless `HERMES_CLOCK=off`. Logs are JSON lines; with
 * OTEL_EXPORTER_OTLP_ENDPOINT set, the relay's metrics are pushed over OTLP.
 *
 * @method startHermes
 * @param {Object} config Runtime config from loadConfig
 * @param {Object} [deps]
 * @param {Object} [deps.logger] Logger with info/warn/error (defaults to the JSON logger)
 * @param {Function} [deps.loadSession] Gaia session loader override
 * @param {Object} [deps.metricReader] OTel metric reader override (tests)
 * @returns {{httpServer: Object, io: Object, serviceIdentity: Object|null, scheduleTicker: Object|null, clockHeartbeat: Object|null, metrics: Object|null, listening: Promise<void>, stop: Function}}
 * @public
 */
function startHermes(config, { logger = createJsonLogger({ service: 'hermes' }), loadSession, metricReader } = {}) {
	const serviceIdentity = createServiceIdentity(config, logger);
	const scheduleTicker = createScheduleTicker(config, serviceIdentity, logger);
	const clockHeartbeat = createClockHeartbeat(config, serviceIdentity, logger);
	const appOptions = {
		config,
		logger,
		getServiceToken: () => (serviceIdentity ? serviceIdentity.getAccessToken() : null)
	};
	if (loadSession) {
		appOptions.loadSession = loadSession;
	}
	const { httpServer, io, counters } = createHermesApp(appOptions);
	let metrics = null;
	try {
		metrics = startMetricsExporter(
			config.telemetry,
			(meter) => registerRelayInstruments(meter, { counters, io }),
			{ reader: metricReader }
		);
	} catch (error) {
		// Telemetry never takes the relay down.
		logger.error('Hermes metrics export failed to start', error);
	}

	const listening = new Promise((resolve) => {
		httpServer.listen(config.port, () => {
			logger.info(`Hermes Socket.IO server running on port ${config.port}`);
			if (serviceIdentity) {
				serviceIdentity.start();
			} else {
				logger.info('Hermes service identity is off (HERMES_CREDENTIAL_FILE is not set): socket handshakes are refused, they need its token for introspection');
			}
			if (!metrics) {
				logger.info('Hermes metrics export is off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)');
			}
			if (scheduleTicker) {
				scheduleTicker.start();
			} else {
				logger.info('Hermes schedules are off (HERMES_SCHEDULES=off or no service identity): no ticks are posted to Gaia');
			}
			if (clockHeartbeat) {
				clockHeartbeat.start();
			} else {
				logger.info('Hermes clock is off (HERMES_CLOCK=off or no service identity): no heartbeat is sent');
			}
			resolve();
		});
	});

	/**
	 * This function stops the identity, schedule and clock timers and the metrics
	 * export, and closes the server.
	 *
	 * @method stop
	 * @param {Function} [done] Called once the server is closed and the metrics are flushed
	 * @returns {void}
	 * @public
	 */
	function stop(done) {
		if (serviceIdentity) {
			serviceIdentity.stop();
		}
		if (scheduleTicker) {
			scheduleTicker.stop();
		}
		if (clockHeartbeat) {
			clockHeartbeat.stop();
		}
		const flushed = metrics
			? metrics.shutdown().catch((error) => logger.error('Hermes metrics shutdown failed', error))
			: Promise.resolve();
		io.close(() => {
			flushed.then(() => {
				if (done) {
					done();
				}
			});
		});
	}

	return { httpServer, io, serviceIdentity, scheduleTicker, clockHeartbeat, metrics, listening, stop };
}

module.exports = { startHermes };

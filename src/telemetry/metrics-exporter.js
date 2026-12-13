/** Longest wait for the last metrics export on shutdown. */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * This function starts the OTel MeterProvider that pushes metrics over
 * OTLP/HTTP to the collector, or returns null when telemetry is off (no
 * OTEL_EXPORTER_OTLP_ENDPOINT). The OTel packages load only when it is on.
 *
 * @method startMetricsExporter
 * @param {Object} telemetry Telemetry config from loadConfig
 * @param {String|null} telemetry.otlpEndpoint Collector base URL
 * @param {String} telemetry.serviceName Resource service.name
 * @param {String} telemetry.environment Resource deployment.environment
 * @param {Number} telemetry.exportIntervalMs Push interval
 * @param {Function} register Called with the Meter to register instruments on
 * @param {Object} [overrides]
 * @param {Object} [overrides.reader] Metric reader to use instead of the OTLP one (tests)
 * @returns {{meterProvider: Object, shutdown: Function}|null} shutdown runs once and settles within 5 s
 * @public
 */
function startMetricsExporter(telemetry, register, { reader } = {}) {
	if (!telemetry || !telemetry.otlpEndpoint) {
		return null;
	}
	const { MeterProvider, PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
	const { resourceFromAttributes } = require('@opentelemetry/resources');

	const metricReader = reader || new PeriodicExportingMetricReader({
		exporter: createOtlpExporter(telemetry.otlpEndpoint),
		exportIntervalMillis: telemetry.exportIntervalMs
	});
	const meterProvider = new MeterProvider({
		resource: resourceFromAttributes({
			'service.name': telemetry.serviceName,
			'deployment.environment': telemetry.environment
		}),
		readers: [metricReader]
	});
	register(meterProvider.getMeter(telemetry.serviceName));

	let stopped = null;
	return {
		meterProvider,
		shutdown: () => {
			if (!stopped) {
				stopped = shutdownWithin(meterProvider, SHUTDOWN_TIMEOUT_MS);
			}
			return stopped;
		}
	};
}

/**
 * This function flushes and shuts down the provider, giving up after
 * `timeoutMs` so a hung collector can't hold the process open. It settles
 * either way and rejects only when the shutdown itself failed in time.
 *
 * @method shutdownWithin
 * @param {Object} meterProvider OTel MeterProvider
 * @param {Number} timeoutMs Longest wait
 * @returns {Promise<void>}
 * @private
 */
function shutdownWithin(meterProvider, timeoutMs) {
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(resolve, timeoutMs);
		timer.unref();
	});
	return Promise.race([meterProvider.shutdown(), timeout]).finally(() => clearTimeout(timer));
}

/**
 * This function creates the OTLP/HTTP metric exporter for the collector's
 * base URL (the OTEL_EXPORTER_OTLP_ENDPOINT convention: /v1/metrics is
 * appended).
 *
 * @method createOtlpExporter
 * @param {String} endpoint Collector base URL
 * @returns {Object} OTLPMetricExporter
 * @private
 */
function createOtlpExporter(endpoint) {
	const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-http');
	return new OTLPMetricExporter({ url: `${endpoint.replace(/\/+$/, '')}/v1/metrics` });
}

module.exports = { startMetricsExporter };

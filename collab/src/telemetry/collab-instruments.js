/**
 * This function registers the collab server's metrics on an OTel meter:
 * gauges for connected clients and open documents (read from Hocuspocus at
 * collection time) and observable counters over the in-memory counters.
 *
 * @method registerCollabInstruments
 * @param {Object} meter OTel Meter
 * @param {Object} deps
 * @param {Object} deps.counters From createCollabCounters
 * @param {Function} deps.connectedClients Returns the number of connected clients
 * @param {Function} deps.openDocuments Returns the number of open documents
 * @returns {void}
 * @public
 */
function registerCollabInstruments(meter, { counters, connectedClients, openDocuments }) {
	meter.createObservableGauge('p4m_collab_clients_connected', { description: 'Connected collab clients' })
		.addCallback((result) => result.observe(connectedClients()));
	meter.createObservableGauge('p4m_collab_documents_open', { description: 'Documents held open in memory' })
		.addCallback((result) => result.observe(openDocuments()));
	const counter = (name, description, field) => meter.createObservableCounter(name, { description })
		.addCallback((result) => result.observe(counters[field]));
	counter('p4m_collab_sync_messages_total', 'Sync messages handled', 'syncMessages');
	counter('p4m_collab_sync_errors_total', 'Sync messages refused, closing the connection', 'syncErrors');
	counter('p4m_collab_persistence_writes_total', 'Document saves to Gaia that succeeded', 'persistenceWrites');
	counter('p4m_collab_persistence_failures_total', 'Document saves to Gaia that failed', 'persistenceFailures');
}

module.exports = { registerCollabInstruments };

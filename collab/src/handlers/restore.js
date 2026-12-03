/**
 * Handler of `restore` (contract §3.2, D-028): restores the doc to one of
 * its versions as a minimal diff of the live editor fragment, so nobody is
 * disconnected and everyone sees one edit. It takes an `auto` version first
 * (so the restore can be undone) and a `restore` version after.
 */
const { SCHEMA_VERSION } = require('deltos');
const { restoreDoneMessage, restoreFailedMessage, restoredMessage } = require('../client-messages');
const { openSnapshot } = require('../version-snapshot');
const { restoreFragment } = require('../fragment-restore');
const { writeRefusal } = require('./write-refusal');

const MAX_ID_LENGTH = 200;

/**
 * @method createRestoreHandler
 * @param {Object} options
 * @param {Object} options.gaia Gaia client, for `getVersion`
 * @param {Object} options.versions VersionStore
 * @param {Object} options.scheduler VersionScheduler, for `retryRestore`
 * @param {Function} options.isLocked `(documentName) => Boolean`
 * @param {Function} options.docIdOf `(documentName) => String|undefined` The loaded doc's id
 * @param {Function} options.tokenOf `(connection) => String|undefined` The requester's Gaia token
 * @param {Object} [options.logger] console-like logger
 * @returns {Function}
 * @public
 */
function createRestoreHandler({ gaia, versions, scheduler, isLocked, docIdOf, tokenOf, logger = console }) {
	return async ({ documentName, document, connection, message }) => {
		const ref = boundedString(message.ref);
		const fail = (code) => connection.sendStateless(restoreFailedMessage(ref, code));
		const token = tokenOf(connection);
		const refusal = writeRefusal({ connection, token, locked: isLocked(documentName) });
		if (refusal !== null) {
			return fail(refusal);
		}
		const versionId = boundedString(message.versionId);
		if (versionId === null || versionId === '') {
			return fail('not_found');
		}

		let version;
		try {
			version = await gaia.getVersion(token, versionId);
		} catch (error) {
			logger.error(`collab: ${documentName} restore version not read (${error.message})`);
			return fail('failed');
		}
		if (version === null || version.docId !== String(docIdOf(documentName))) {
			return fail('not_found');
		}
		if (Number(version.schemaVersion) > SCHEMA_VERSION) {
			return fail('schema_version');
		}

		let snapshot;
		try {
			snapshot = openSnapshot(version.state);
		} catch (error) {
			logger.error(`collab: ${documentName} restore version ${versionId} not readable (invalid state or schema version)`);
			return fail('failed');
		}
		if (snapshot.status === 'too_new') {
			return fail('schema_version');
		}

		try {
			try {
				await versions.take(documentName, document, { kind: 'auto', ifChanged: true });
			} catch (error) {
				// Without it the restore could not be undone, so nothing is restored.
				logger.error(`collab: ${documentName} version before restore not saved (${error.message})`);
				return fail('failed');
			}
			// The doc may have been locked or unloaded while Gaia answered.
			if (isLocked(documentName)) {
				return fail('doc_locked');
			}
			if (!versions.isOpen(documentName, document)) {
				return fail('failed');
			}
			try {
				restoreFragment(document, snapshot.ydoc);
			} catch (error) {
				logger.error(`collab: ${documentName} restore of version ${versionId} not applied (content does not fit the schema)`);
				return fail('failed');
			}
		} finally {
			snapshot.ydoc.destroy();
		}

		let restoreVersionId = null;
		try {
			restoreVersionId = await versions.take(documentName, document, { kind: 'restore', restoredFromId: versionId, token });
		} catch (error) {
			logger.error(`collab: ${documentName} restore version not saved (${error.message})`);
		}
		if (restoreVersionId === null) {
			scheduler.retryRestore(documentName, document, versionId);
		} else {
			// A retry of an earlier restore would record the wrong version.
			scheduler.clearRestore(documentName);
		}
		connection.sendStateless(restoreDoneMessage(ref, restoreVersionId));
		document.broadcastStateless(restoredMessage(versionId, connection.context?.userId));
	};
}

/**
 * @method boundedString
 * @param {*} value
 * @returns {String|null} The value when it is a string of at most 200 characters, else null
 * @private
 */
function boundedString(value) {
	return typeof value === 'string' && value.length <= MAX_ID_LENGTH ? value : null;
}

module.exports = { createRestoreHandler };

'use strict';
/**
 * Keeps the reading fresh of each enabled agent that `selectAgentIdsToRead` picks: a read per agent each refresh
 * interval, one read per agent at a time, backoff after failures, a re-read when a window's reset time passes, and a
 * redraw every 30 s for relative times. An agent it does not pick is never read.
 */
const { createModuleLog } = require('../../shared/log.js');
const { usageFailure, errorDetail } = require('../../shared/usage-window.js');
const { NO_BACKOFF, backoffAfter, canRead, hasResetPassed } = require('./usage-polling-core.js');

const log = createModuleLog('usage-polling');
const REDRAW_TICK_MS = 30_000;
const MIN_INTERVAL_SECONDS = 30;

function describeResult(result) {
    if (result.isOk) return `${result.snapshot.windows.length} windows`;
    return result.detail ? `${result.reason} (${result.detail})` : result.reason;
}

/**
 * @param {{
 *   agents: { id: string, readUsage(environment: object): Promise<object> }[],
 *   readSettings: () => { agents: string[], refreshIntervalSeconds: number },
 *   selectAgentIdsToRead: (settings: object) => string[],
 *   readEnvironment: () => object,
 *   onChange: () => void,
 * }} wiring  `selectAgentIdsToRead`: given the settings, the enabled agent ids to read
 */
function createUsagePoller({ agents, readSettings, selectAgentIdsToRead, readEnvironment, onChange }) {
    const states = new Map(
        agents.map((agent) => [agent.id, { agent, lastResult: undefined, lastSnapshot: undefined, isReading: false, backoff: NO_BACKOFF }]),
    );
    let pollTimer;
    let redrawTimer;

    function notifyChange() {
        try {
            onChange();
        } catch (error) {
            log.error('redraw failed:', error);
        }
    }

    /**
     * The enabled agents, in the order the settings list them: `states` of those read, and `unreadAgents`, the
     * descriptors of those left unread.
     */
    function getAgentStates() {
        const settings = readSettings();
        const idsToRead = new Set(selectAgentIdsToRead(settings));
        const seen = new Set();
        const enabled = settings.agents
            .filter((id) => !seen.has(id) && seen.add(id))
            .map((id) => states.get(id))
            .filter(Boolean);
        return {
            states: enabled.filter((state) => idsToRead.has(state.agent.id)),
            unreadAgents: enabled.filter((state) => !idsToRead.has(state.agent.id)).map((state) => state.agent),
        };
    }

    async function readAgent(state, isForced) {
        if (state.isReading) return;
        if (!canRead({ backoff: state.backoff, lastResult: state.lastResult, isForced, nowMs: Date.now() })) {
            log.verbose(`${state.agent.id}: waiting until ${new Date(state.backoff.nextAllowedMs).toISOString()}`);
            return;
        }
        state.isReading = true;
        let result;
        try {
            result = await state.agent.readUsage(readEnvironment());
        } catch (error) {
            log.error(`${state.agent.id} reader threw instead of answering a failure:`, error);
            result = usageFailure('error', errorDetail(error));
        } finally {
            state.isReading = false;
        }
        state.lastResult = result;
        if (result.isOk) state.lastSnapshot = result.snapshot;
        state.backoff = backoffAfter(state.backoff, result, Date.now());
        log.verbose(`${state.agent.id}: ${describeResult(result)}`);
        notifyChange();
    }

    /** Reads every agent to read; a forced read skips error backoff but never a rate-limit wait. */
    function readAll(isForced) {
        return Promise.all(getAgentStates().states.map((state) => readAgent(state, isForced)));
    }

    function onRedrawTick() {
        const nowMs = Date.now();
        for (const state of getAgentStates().states) {
            if (hasResetPassed(state.lastSnapshot, nowMs)) void readAgent(state, false);
        }
        notifyChange();
    }

    function stopTimers() {
        clearInterval(pollTimer);
        clearInterval(redrawTimer);
    }

    /** Starts the timers with the current interval and reads every agent to read now. */
    function restart() {
        stopTimers();
        const seconds = Math.max(MIN_INTERVAL_SECONDS, readSettings().refreshIntervalSeconds);
        pollTimer = setInterval(() => void readAll(false), seconds * 1000);
        redrawTimer = setInterval(onRedrawTick, REDRAW_TICK_MS);
        log.lifecycle(`reading every ${seconds} s`);
        void readAll(true);
    }

    return { restart, readAll, getAgentStates, dispose: stopTimers };
}

module.exports = { createUsagePoller };

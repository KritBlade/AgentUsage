'use strict';
/**
 * Reads Antigravity's usage by running agy's read-only `/quota` command in print mode. agy signs itself in, so
 * AgentUsage reads no Antigravity token. `--log-file` points at the null device so polling leaves no log files.
 * agy opens Google's sign-in page whenever it cannot renew its token, as after the PC wakes from sleep before the network
 * is back. Two guards keep a read from opening it:
 * - agy is not run while Google's sign-in server cannot be reached; the read fails and is retried after the backoff.
 * - agy runs with `quotaProcessOptions`: on Windows it cannot find `rundll32`, which opens the page. A run that asks for
 *   a sign-in anyway is stopped at once and reported.
 * agy's auto-update is off, so it never opens the updater's console window. A run is stopped after 60 s, or once it has
 * printed more than 4 MB.
 */
const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const { createModuleLog } = require('../../shared/log.js');
const { usageFailure } = require('../../shared/usage-window.js');
const { isSignInRequest, parseAntigravityQuota, quotaFailureText, quotaProcessOptions } = require('./antigravity-usage-core.js');

const log = createModuleLog('antigravity-usage');
const QUOTA_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT_CHARACTERS = 4 * 1024 * 1024;
/** The server agy renews its token with; the read's network check connects to it. */
const SIGN_IN_SERVER = Object.freeze({ host: 'oauth2.googleapis.com', port: 443 });
const NETWORK_CHECK_TIMEOUT_MS = 5_000;
const SIGN_IN_STOP_REASON = 'asked for a sign-in';

/**
 * Connects to agy's sign-in server and closes the connection at once. Answers undefined once it connects, or the reason
 * it could not, such as `ENOTFOUND` while DNS is not back.
 */
function signInServerProblem() {
    return new Promise((resolve) => {
        const socket = net.connect(SIGN_IN_SERVER);
        const finish = (problem) => {
            socket.destroy();
            resolve(problem);
        };
        socket.setTimeout(NETWORK_CHECK_TIMEOUT_MS, () => finish(`no connection within ${NETWORK_CHECK_TIMEOUT_MS / 1000} s`));
        socket.once('connect', () => finish(undefined));
        socket.once('error', (error) => finish(error.code ?? error.message));
    });
}

/** @returns {Promise<import('../../shared/usage-window.js').UsageResult>} */
async function readAntigravityUsage({ antigravityCommand, homedir, env }) {
    const networkProblem = await signInServerProblem();
    if (networkProblem) {
        const detail = `${SIGN_IN_SERVER.host} cannot be reached (${networkProblem}), so agy was not run`;
        log.warn(detail);
        return usageFailure('error', detail);
    }
    return runQuota({ antigravityCommand, homedir, env });
}

/** @returns {Promise<import('../../shared/usage-window.js').UsageResult>} */
function runQuota({ antigravityCommand, homedir, env }) {
    const args = ['-p', '/quota', '--output-format', 'json', '--log-file', os.devNull];
    return new Promise((resolve) => {
        const child = spawn(antigravityCommand, args, quotaProcessOptions({ homedir, environmentVariables: env, platform: process.platform }));
        const output = { stdout: '', stderr: '' };
        let stopReason;
        let isSettled = false;
        const timer = setTimeout(() => stop(`stopped after ${QUOTA_TIMEOUT_MS / 1000} s`), QUOTA_TIMEOUT_MS);

        function stop(reason) {
            if (stopReason) return;
            stopReason = reason;
            child.kill();
        }

        function settle(result) {
            if (isSettled) return;
            isSettled = true;
            clearTimeout(timer);
            resolve(result);
        }

        for (const streamName of ['stdout', 'stderr']) {
            child[streamName].setEncoding('utf8');
            child[streamName].on('data', (chunk) => {
                output[streamName] += chunk;
                if (output[streamName].length > OUTPUT_LIMIT_CHARACTERS) stop(`stopped after printing more than 4 MB on ${streamName}`);
                else if (streamName === 'stderr' && isSignInRequest(output.stderr)) stop(SIGN_IN_STOP_REASON);
            });
        }

        child.once('error', (error) => {
            if (error.code === 'ENOENT') {
                // EXPECTED: agy is not installed, or not on VS Code's PATH.
                log.verbose(`${antigravityCommand} not found`);
                settle(usageFailure('not-connected', `${antigravityCommand} not found`));
                return;
            }
            log.warn(`${antigravityCommand} -p /quota could not run:`, error);
            settle(usageFailure('error', `${antigravityCommand} could not run: ${error.message}`));
        });

        child.once('close', (code, signal) => {
            if (isSettled) return;
            if (isSignInRequest(output.stderr)) {
                log.warn(`${antigravityCommand} -p /quota asked for a sign-in (exit code ${code}, signal ${signal ?? 'none'}); stopped it`);
                settle(usageFailure('error', `agy needs a sign-in: run ${antigravityCommand} and sign in`));
                return;
            }
            if (code !== 0 || stopReason) {
                const said = quotaFailureText(output.stdout, output.stderr);
                log.warn(
                    `${antigravityCommand} -p /quota failed (exit code ${code}, signal ${signal ?? 'none'}` +
                        `${stopReason ? `, ${stopReason}` : ''})${said ? `: ${said}` : ''}`,
                );
                settle(usageFailure('error', said || `agy ${stopReason ?? `exited with code ${code}`}`));
                return;
            }
            const parsed = parseAntigravityQuota(output.stdout, new Date());
            if (parsed.problem) {
                log.warn(parsed.problem);
                settle(usageFailure('error', parsed.problem));
                return;
            }
            if (parsed.droppedBuckets.length > 0) log.warn(`dropped Antigravity buckets: ${parsed.droppedBuckets.join(', ')}`);
            log.trace('quota answer:', output.stdout);
            log.verbose(`read ${parsed.snapshot.windows.length} windows`);
            settle({ isOk: true, snapshot: parsed.snapshot });
        });
    });
}

module.exports = { readAntigravityUsage };

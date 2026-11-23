'use strict';
/**
 * Reads Antigravity's usage by running agy's read-only `/quota` command in print mode. agy signs itself in, so
 * AgentUsage reads no Antigravity token. `--log-file` points at the null device so polling leaves no log files. agy runs
 * with `quotaProcessOptions`: no console or terminal, so it never opens a sign-in page, and its auto-update off, so it
 * never opens the updater's console window. A run is stopped after 60 s, or once it has printed more than 4 MB.
 */
const { spawn } = require('node:child_process');
const os = require('node:os');
const { createModuleLog } = require('../../shared/log.js');
const { usageFailure } = require('../../shared/usage-window.js');
const { parseAntigravityQuota, quotaFailureText, quotaProcessOptions } = require('./antigravity-usage-core.js');

const log = createModuleLog('antigravity-usage');
const QUOTA_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT_CHARACTERS = 4 * 1024 * 1024;

/** @returns {Promise<import('../../shared/usage-window.js').UsageResult>} */
function readAntigravityUsage({ antigravityCommand, homedir, env }) {
    const args = ['-p', '/quota', '--output-format', 'json', '--log-file', os.devNull];
    return new Promise((resolve) => {
        const child = spawn(antigravityCommand, args, quotaProcessOptions({ homedir, environmentVariables: env }));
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

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';
import { runActorInput } from './apify/runner.js';
import { createWebsiteJobs } from './apify/website.js';
import { GoogleFlightsProvider } from './providers/google-flights.js';
import { EmailService } from './services/email.service.js';

async function main() {
  const jobs = createWebsiteJobs(config, 'home');
  const provider = new GoogleFlightsProvider({ channel: config.BROWSER_CHANNEL, headless: true, timeoutMs: 80000 });
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
  console.log('[Home] Waiting for website jobs');
  while (!stop.signal.aborted) {
    try {
      const jobId = await jobs.pollHome();
      if (jobId && !stop.signal.aborted) {
        const output = await runActorInput({ action: 'website-check', jobId }, {
          runId: randomUUID().replaceAll('-', ''), provider, env: process.env, openWebsiteJobs: () => jobs,
          createEmail: (options, recipient) => new EmailService(options, fetch, recipient),
          openRepository: async () => { throw new Error('Home worker requires a website job'); },
        });
        console.log('[Home] Job', jobId, output.status);
      }
    } catch (error) {
      // Ask the queue again. Only a job that the database still considers unclaimed can be picked up.
      console.error('[Home] Poll or job failed:', error instanceof Error ? error.message : 'unknown error');
    }
    await delay(10000, undefined, { signal: stop.signal }).catch(() => {});
  }
}
main().catch(() => { console.error('[Home] Invalid worker configuration'); process.exitCode = 1; });

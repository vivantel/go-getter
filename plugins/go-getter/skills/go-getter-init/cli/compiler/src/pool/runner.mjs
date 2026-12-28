// The detached runner of `withReleases` (project.mjs): `node runner.mjs <main checkout> <queue file>`.
import { poolConfig } from './config.mjs';
import { runQueued } from './project.mjs';
import { warmClaimed } from './warm.mjs';

const [main, file] = process.argv.slice(2);
const config = poolConfig(main);
runQueued(main, config, file, (slot, log) => warmClaimed(main, config, log, slot));

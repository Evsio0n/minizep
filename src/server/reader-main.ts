import {createServer} from 'node:http';
import {PostgresStore} from '../store/postgres-store.js';
import {parseTokens} from './auth.js';
import {createReader} from './reader.js';

const host = process.env.MINIZEP_REVIEW_HOST ?? '127.0.0.1';
if (!process.env.MINIZEP_DATABASE_URL || !/^(127\.0\.0\.1|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/.test(host))
  throw new Error('A database and loopback or tailnet address are required');
const store = new PostgresStore({readOnly:true});
const tokens = parseTokens(process.env.MINIZEP_TOKENS);
for (const key of Object.keys(process.env)) if(key.startsWith('MINIZEP_')) delete process.env[key];
await store.health();
const server = createServer(createReader(store,store.accessStore(),tokens));
server.listen(18791,host);
process.on('SIGTERM',()=>server.close(()=>void store.close()));

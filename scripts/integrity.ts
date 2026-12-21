import { loadConfig } from '../src/server/config';
import { Ledger } from '../src/server/storage';

const store = new Ledger(loadConfig());
try {
  console.log(JSON.stringify(await store.integrity(process.argv.includes('--rebuild'))));
} finally {
  await store.close();
}

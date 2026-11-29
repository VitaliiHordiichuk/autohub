import { pool } from '../src/config/db.js';
import { runGlassBackfill } from '../src/services/CustomerTaxonomyGlassBackfillService.js';
const options={};
try {
  for(const arg of process.argv.slice(2)) {
    if(arg==='--apply') options.mode='APPLY';
    else if(arg.startsWith('--confirm=')) options.confirmation=arg.slice(10);
    else if(/^--expected-count=\d+$/.test(arg)) options.expectedCount=Number(arg.slice(17));
    else throw new Error(`Unknown glass backfill argument: ${arg}`);
  }
  console.log(JSON.stringify(await runGlassBackfill(options),null,2));
} catch(error) { console.error(error.message);process.exitCode=1; }
finally { await pool.end(); }
